// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * @modelscript/sysml2 — SysML v2 Language Definition
 *
 * Declarative language definition composing Xtext-derived GLR grammar rules,
 * Salsa semantic queries, formal verification lints, and diagram graphics.
 */

import { sysml2Actions } from "./actions.js";
import { sysmlEdgeGraphics, sysmlGroupGraphics, sysmlNodeGraphics, sysmlUsageGraphics } from "./graphics.js";
import { sysml2TabularConfig } from "./tabular.js";
import { sysml2PolyglotConfig } from "./tgg.js";
import { sysml2Writeback } from "./writeback.js";

import {
  SysmlRuleSelf,
  allocationQueries,
  calculationDefinitionModel,
  calculationQueries,
  calculationUsageModel,
  calculationUsageQueries,
  constraintDefinitionModel,
  constraintDefinitionQueries,
  constraintUsageModel,
  constraintUsageQueries,
  defAttrs,
  definitionModel,
  definitionStructuralQueries,
  importModel,
  packageTraceabilityModel,
  packageTraceabilityQueries,
  requirementDefinitionModel,
  requirementQueries,
  requirementUsageModel,
  requirementUsageQueries,
  satisfyRequirementModel,
  satisfyRequirementQueries,
  stateDefinitionModel,
  stateQueries,
  stateUsageModel,
  usageAttrs,
  usageModel,
  usageQueries,
  verificationCaseDefinitionModel,
  verificationCaseQueries,
  verificationCaseUsageModel,
  verificationCaseUsageQueries,
} from "./queries.js";

import { sysml2CompilerLints } from "./compiler-lints.js";
import {
  actionDefinitionLints,
  actionUsageLints,
  aliasLints,
  allocationLints,
  bindingConnectorLints,
  calculationDefinitionLints,
  calculationUsageLints,
  connectionLints,
  constraintDefinitionLints,
  constraintUsageLintRules,
  definitionLints,
  enumValueLints,
  flowLints,
  importLints,
  packageTraceabilityLints,
  requirementDefinitionLintsEnhanced,
  requirementUsageLintsEnhanced,
  satisfyRequirementLints,
  stateDefinitionLints,
  stateUsageLints,
  transitionUsageLints,
  usageLints,
  verificationCaseDefinitionLints,
  verificationCaseUsageLints,
  verifyRequirementLints,
  viewDefinitionLints,
  viewUsageLints,
} from "./lints.js";

export * from "./compiler-lints.js";
export * from "./graphics.js";
export * from "./lints.js";
export * from "./queries.js";

import {
  choice,
  def,
  error,
  field,
  language,
  optional,
  prec,
  ref,
  repeat,
  repeat1,
  semanticToken,
  seq,
  token,
} from "@modelscript/dsl";
import type { QueryDB, SymbolEntry } from "@modelscript/runtime";
import { SysML2ErrorCode } from "./errors.js";

const PREC = {
  CONDITIONAL: 1,
  NULL_COALESCING: 2,
  IMPLIES: 3,
  OR: 4,
  XOR: 5,
  AND: 6,
  EQUALITY: 7,
  CLASSIFICATION: 8,
  RELATIONAL: 9,
  RANGE: 10,
  ADDITIVE: 11,
  MULTIPLICATIVE: 12,
  EXPONENTIATION: 13,
  UNARY: 14,
  EXTENT: 15,
  PRIMARY: 16,
} as const;

export const sysml2Language = language({
  name: "sysml2",
  displayName: "SysML v2",
  fileExtensions: [".sysml", ".sysml2", ".kerml"],
  maturity: "beta",
  ui: {
    panels: [
      {
        id: "sysmlWorkbench",
        viewType: "modelscript.sysmlWorkbench",
        title: "SysML v2 Requirements & Element Workbench",
        shortTitle: "SysML Studio",
        selector: ["*.sysml", "*.sysml2"],
        priority: "option",
        targets: ["vscode", "editor", "artifact"],
        entry: "./src/ui/SysmlPanel.tsx",
        artifactViewTypes: ["sysml2", "sysml"],
      },
    ],
    stencils: [
      {
        label: "Part Def",
        snippet: "\npart def SubSystem {\n  attribute mass : Real = 10.0;\n}\n",
      },
      {
        label: "Port Def",
        snippet: "\nport def SignalPort {\n  in item cmd : Real;\n  out item status : Real;\n}\n",
      },
      {
        label: "Requirement",
        snippet:
          "\nrequirement def <'REQ-NEW'> PerformanceReq {\n  doc /* System shall satisfy target response time */\n}\n",
      },
      {
        label: "Action Def",
        snippet: "\naction def ExecuteControl {\n  in item sensorIn;\n  out item actuatorOut;\n}\n",
      },
    ],
    toolbarButtons: [
      {
        id: "autoLayout",
        label: "Auto-Layout SysML Diagram",
        tooltip: "Re-run automatic schematic layout on the current SysML v2 diagram",
        icon: "flowchart",
        views: ["diagram"],
        targets: ["editor"],
        placement: "primary",
        order: 10,
        command: "editor:autoLayout",
      },
      {
        id: "verifyRequirements",
        label: "Verify SysML Requirements & Constraints",
        shortLabel: "Verify",
        tooltip: "Run formal verification and requirement traceability checks",
        icon: "shield-check",
        views: ["diagram", "inspector", "code"],
        targets: ["editor"],
        placement: "primary",
        order: 20,
        command: "editor:runFormalLints",
      },
      {
        id: "addSysmlPart",
        label: "Add Part Definition",
        shortLabel: "Part",
        tooltip: "Insert a SysML v2 Part Definition block",
        icon: "stack",
        iconSvg:
          '<rect x="2.25" y="3" width="11.5" height="10" rx="1.4" fill="currentColor" fill-opacity="0.14" stroke="currentColor" stroke-width="1.35"/><line x1="2.25" y1="6.5" x2="13.75" y2="6.5" stroke="currentColor" stroke-width="1.15"/>',
        views: ["diagram"],
        targets: ["editor"],
        placement: "overflow",
        order: 30,
        command: "editor:insertStencil:Part Def",
      },
      {
        id: "addSysmlPort",
        label: "Add Port Definition",
        shortLabel: "Port",
        tooltip: "Insert a SysML v2 Port Definition",
        icon: "circuit-board",
        iconSvg:
          '<rect x="5" y="5" width="6" height="6" rx="1" fill="currentColor" fill-opacity="0.18" stroke="currentColor" stroke-width="1.35"/><line x1="2" y1="8" x2="5" y2="8" stroke="currentColor" stroke-width="1.35"/><line x1="11" y1="8" x2="14" y2="8" stroke="currentColor" stroke-width="1.35"/>',
        views: ["diagram"],
        targets: ["editor"],
        placement: "overflow",
        order: 35,
        command: "editor:insertStencil:Port Def",
      },
    ],
  },

  lsp: {
    fileExtensions: [".sysml", ".sysml2", ".kerml"],
    icons: {
      light: "./assets/sysml2/icon-light.png",
      dark: "./assets/sysml2/icon-dark.png",
    },
    folding: [
      { rule: "Documentation", kind: "comment", defaultCollapsed: true, collapsedText: "doc /* ... */" },
      { rule: "Comment", kind: "comment" },
      { rule: "MetadataUsage", kind: "region", defaultCollapsed: true, collapsedText: "@..." },
      { rule: "Import", kind: "imports" },
      "Package",
      "LibraryPackage",
      "MetadataDefinition",
      "AttributeDefinition",
      "AttributeUsage",
      "ItemDefinition",
      "ItemUsage",
      "PartDefinition",
      "PartUsage",
      "PortDefinition",
      "PortUsage",
      "ConnectionDefinition",
      "ConnectionUsage",
      "InterfaceDefinition",
      "InterfaceUsage",
      "AllocationDefinition",
      "AllocationUsage",
      "ActionDefinition",
      "ActionUsage",
      "ConstraintDefinition",
      "ConstraintUsage",
      "RequirementDefinition",
      "RequirementUsage",
      "StateDefinition",
      "StateUsage",
      "ViewDefinition",
      "ViewUsage",
    ],
  },

  writeback: sysml2Writeback,

  // Tier-1 arena-native WASM CST compiler lints (`facade.getDiagnostics`)
  lints: sysml2CompilerLints,

  actions: sysml2Actions,

  mcp: {
    serverName: "sysml2-mcp",
    serverVersion: "1.0.0",
    tools: [
      {
        name: "sysml2_extract_topology",
        description: "Extracts physical connection and port topology from a SysML v2 part definition.",
        category: "ast",
        inputSchema: {
          name: { type: "string", description: "Fully qualified part name", required: true },
        },
      },
      {
        name: "sysml2_verify_requirements",
        description: "Evaluates requirement satisfaction matrices and constraint checks across a SysML v2 model.",
        category: "query",
        inputSchema: {
          partName: { type: "string", description: "Part name to verify", required: true },
        },
      },
      {
        name: "hybrid_simulate",
        description: "Flatten and simulate a hybrid SysML v2 / Modelica system.",
        category: "simulation",
        inputSchema: {
          name: { type: "string", description: "Fully qualified part/class name to simulate", required: true },
          paths: {
            type: "array",
            description: "Paths to load into UnifiedWorkspace",
            required: true,
            items: { type: "string" },
          },
          startTime: { type: "number", description: "Simulation start time", default: 0 },
          stopTime: { type: "number", description: "Simulation stop time", default: 10 },
        },
      },
    ],
    resources: [
      {
        uriTemplate: "sysml2://workspace/{partName}/topology",
        name: "SysML2 Topology Resource",
        mimeType: "application/json",
        description: "Directed port-connection topology graph of a SysML v2 part",
      },
    ],
    prompts: [
      {
        name: "sysml2_trace_requirements",
        description: "Trace requirements from high-level system requirements down to behavioral parts",
        arguments: [{ name: "requirementId", description: "Target requirement ID", required: true }],
        template: (args: Record<string, string>) => `Trace requirements from ${args["requirementId"]}`,
      },
    ],
  },

  primitives: {
    nestedComment: { open: "/*", close: "*/" },
  },

  extras: ($) => [/\s/, $["ML_NOTE"]!, $["SL_NOTE"]!],

  conflicts: ($) => [
    [$["LiteralInteger"]!, $["RealValue"]!],
    [$["FeatureReferenceMember"]!, $["ElementReferenceMember"]!, $["OwnedFeatureChaining"]!],
    [$["Qualification"]!],
    [$["_FeatureChain"]!],
    [$["_postfix_operation"]!],
    [$["MeasurementExpression"]!, $["PrimaryExpression"]!],
    // All definition and usage rules share modifier keyword prefixes
    [
      $["DefaultReferenceUsage"]!,
      $["ReferenceUsage"]!,
      $["AttributeDefinition"]!,
      $["AttributeUsage"]!,
      $["EnumerationDefinition"]!,
      $["EnumerationUsage"]!,
      $["EnumeratedValue"]!,
      $["OccurrenceDefinition"]!,
      $["OccurrenceUsage"]!,
      $["ItemDefinition"]!,
      $["ItemUsage"]!,
      $["PartDefinition"]!,
      $["PartUsage"]!,
      $["PortDefinition"]!,
      $["PortUsage"]!,
      $["ConnectionDefinition"]!,
      $["ConnectionUsage"]!,
      $["InterfaceDefinition"]!,
      $["InterfaceUsage"]!,
      $["AllocationDefinition"]!,
      $["AllocationUsage"]!,
      $["FlowDefinition"]!,
      $["FlowUsage"]!,
      $["SuccessionFlowUsage"]!,
      $["BindingConnectorAsUsage"]!,
      $["SuccessionAsUsage"]!,
      $["ActionDefinition"]!,
      $["ActionUsage"]!,
      $["PerformActionUsage"]!,
      $["CalculationDefinition"]!,
      $["CalculationUsage"]!,
      $["ConstraintDefinition"]!,
      $["ConstraintUsage"]!,
      $["AssertConstraintUsage"]!,
      $["RequirementDefinition"]!,
      $["RequirementUsage"]!,
      $["SatisfyRequirementUsage"]!,
      $["ConcernDefinition"]!,
      $["ConcernUsage"]!,
      $["CaseDefinition"]!,
      $["CaseUsage"]!,
      $["AnalysisCaseDefinition"]!,
      $["AnalysisCaseUsage"]!,
      $["VerificationCaseDefinition"]!,
      $["VerificationCaseUsage"]!,
      $["UseCaseDefinition"]!,
      $["UseCaseUsage"]!,
      $["IncludeUseCaseUsage"]!,
      $["StateDefinition"]!,
      $["StateUsage"]!,
      $["ExhibitStateUsage"]!,
      $["ViewDefinition"]!,
      $["ViewUsage"]!,
      $["ViewpointDefinition"]!,
      $["ViewpointUsage"]!,
      $["RenderingDefinition"]!,
      $["RenderingUsage"]!,
      $["MetadataDefinition"]!,
      $["UserDefinedDefinition"]!,
      $["IndividualDefinition"]!,
      $["EventOccurrenceUsage"]!,
      $["KermlClassifierDefinition"]!,
      $["KermlTypeDefinition"]!,
      $["KermlDataTypeDefinition"]!,
      $["KermlClassDefinition"]!,
      $["KermlStructureDefinition"]!,
      $["KermlAssociationDefinition"]!,
      $["KermlInteractionDefinition"]!,
      $["KermlBehaviorDefinition"]!,
      $["KermlFunctionDefinition"]!,
      $["KermlPredicateDefinition"]!,
      $["KermlMetaclassDefinition"]!,
      $["KermlMultiplicityDefinition"]!,
      $["KermlFeatureUsage"]!,
      $["KermlConnectorUsage"]!,
      $["KermlStepUsage"]!,
      $["KermlExprUsage"]!,
      $["MergeNode"]!,
      $["DecisionNode"]!,
      $["JoinNode"]!,
      $["ForkNode"]!,
      $["AcceptActionNode"]!,
      $["SendActionNode"]!,
      $["AssignActionNode"]!,
      $["TerminateActionNode"]!,
      $["VerifyRequirementUsage"]!,
      $["ObjectiveRequirementUsage"]!,
    ],
    [$["_usage_modifier"]!, $["ReferenceUsage"]!],
    [$["PrefixMetadataAnnotation"]!, $["PrefixMetadataMember"]!],
    [$["OwnedReferenceSubsetting"]!, $["OwnedFeatureChaining"]!],
    [$["OwnedFeatureTyping"]!, $["OwnedFeatureChaining"]!],
    [$["OwnedSubsetting"]!, $["OwnedFeatureChaining"]!],
    [$["OwnedSubclassification"]!, $["OwnedSubsetting"]!, $["OwnedFeatureChaining"]!],
    [$["OwnedSubclassification"]!, $["OwnedFeatureChaining"]!],
    [$["OwnedRedefinition"]!, $["OwnedFeatureChaining"]!],
    [$["OwnedCrossSubsetting"]!, $["OwnedFeatureChaining"]!],
    [$["Qualification"]!, $["QualifiedName"]!],
    [$["_FeatureSpecializationPart"]!],
    [$["_SubclassificationPart"]!, $["_FeatureSpecializationPart"]!],
    [$["_SubclassificationPart"]!, $["_Subsettings"]!],
    [$["MetadataUsage"]!, $["ClassificationTestOperator"]!],
    [$["_Identification"]!, $["QualifiedName"]!],
    [$["_Identification"]!],
    [$["_ActionBody"]!, $["StateActionUsage"]!],
    [$["_ActionBodyItem"]!, $["_CalculationBody"]!],
    [$["FeatureReferenceMember"]!, $["InstantiatedTypeMember"]!],
    // GLR lookahead ambiguities whitelisted for SysML v2 grammar
    [$["VisibilityIndicator"]!, $["PrefixMetadataMember"]!],
    [$["VisibilityIndicator"]!, $["_EmptySuccessionMember"]!, $["PrefixMetadataMember"]!],
    [$["VisibilityIndicator"]!, $["_EmptySuccessionMember"]!],
    [$["VisibilityIndicator"]!, $["PrefixMetadataAnnotation"]!],
    [$["VisibilityIndicator"]!, $["ReferenceUsage"]!],
    [$["VisibilityIndicator"]!, $["Comment"]!],
    [$["VisibilityIndicator"]!, $["Documentation"]!],
    [$["_OptShortName"]!, $["_Identification"]!, $["ID"]!, $["UNRESTRICTED_NAME"]!],
    [$["_OptSuccessionDecl"]!, $["ID"]!, $["UNRESTRICTED_NAME"]!, $["MultiplicityRange"]!],
    [$["OwnedExpression"]!, $["RangeExpression"]!, $["_NullCoalescingTail"]!],
    [$["_OptMetadataDecl"]!, $["ID"]!, $["UNRESTRICTED_NAME"]!],
    [$["_LitOrRef"]!, $["_BaseExpression"]!],
    [$["_OptRefSubDot"]!, $["_GlobalQualification"]!, $["GlobalQualification"]!, $["ID"]!, $["UNRESTRICTED_NAME"]!],
    [$["_OptFrom"]!, $["ID"]!, $["UNRESTRICTED_NAME"]!],
    [$["_usage_modifier"]!, $["PrefixMetadataAnnotation"]!],
    [$["_usage_modifier"]!, $["_PrefixMetadataAnnotation"]!],
    [$["_usage_modifier"]!, $["GlobalQualification"]!],
    [$["_usage_modifier"]!, $["_GlobalQualification"]!],
    [$["_usage_modifier"]!, $["UnaryOperator"]!],
    [$["_usage_modifier"]!, $["MultiplicityRange"]!],
    [$["_usage_modifier"]!, $["UsageDeclaration"]!],
    [$["_usage_modifier"]!, $["_UsageDeclaration"]!],
    [$["_usage_modifier"]!, $["_Redefinitions"]!],
    [$["_usage_modifier"]!, $["_Subsettings"]!],
    [$["_usage_modifier"]!, $["_References"]!],
    [$["_usage_modifier"]!, $["_Crosses"]!],
    [$["_usage_modifier"]!, $["_Typings"]!],
    [$["_usage_modifier"]!, $["OwnedRedefinition"]!],
    [$["_usage_modifier"]!, $["OwnedSubsetting"]!],
    [$["_usage_modifier"]!, $["OwnedMultiplicity"]!],
    [$["_usage_modifier"]!, $["EnumerationUsage"]!],
    [$["_usage_modifier"]!, $["EnumeratedValue"]!],
    [$["_usage_modifier"]!, $["EnumerationDefinition"]!, $["EnumerationUsage"]!],
    [$["_usage_modifier"]!, $["AssertConstraintUsage"]!, $["ConstraintUsage"]!],
    [$["_usage_modifier"]!, $["ConstraintDefinition"]!, $["ConstraintUsage"]!, $["AssertConstraintUsage"]!],
    [
      $["_usage_modifier"]!,
      $["_Typings"]!,
      $["_Subsettings"]!,
      $["_References"]!,
      $["_Crosses"]!,
      $["_Redefinitions"]!,
    ],
    [$["_usage_modifier"]!, $["_Identification"]!, $["Name"]!, $["ID"]!, $["UNRESTRICTED_NAME"]!],
    [$["Comment"]!],
    [$["Comment"]!, $["REGULAR_COMMENT"]!, $["STRING_VALUE"]!],
    [$["Documentation"]!],
    [$["Documentation"]!, $["REGULAR_COMMENT"]!, $["STRING_VALUE"]!],
    [$["TextualRepresentation"]!],
    [$["TextualRepresentation"]!, $["Comment"]!],
    [$["TextualRepresentation"]!, $["REGULAR_COMMENT"]!, $["STRING_VALUE"]!],
    [$["_Identification"]!, $["ID"]!, $["UNRESTRICTED_NAME"]!],
    [$["_Identification"]!, $["Name"]!, $["ID"]!, $["UNRESTRICTED_NAME"]!],
    [
      $["_Identification"]!,
      $["GlobalQualification"]!,
      $["_GlobalQualification"]!,
      $["MultiplicityRange"]!,
      $["ID"]!,
      $["UNRESTRICTED_NAME"]!,
    ],
    [$["_Identification"]!, $["MultiplicityRange"]!],
    [$["_Identification"]!, $["_FeatureSpecializationPart"]!],
    [$["_Identification"]!, $["FeatureSpecializationPart"]!],
    [$["_Identification"]!, $["Dependency"]!],
    [$["MultiplicityRange"]!, $["_FeatureSpecializationPart"]!],
    [$["MultiplicityRange"]!, $["_UsageDeclaration"]!, $["ID"]!, $["UNRESTRICTED_NAME"]!],
    [$["MultiplicityRange"]!, $["OwnedMultiplicity"]!],
    [$["_MultiplicityPart"]!],
    [$["_MultiplicityPart"]!, $["OwnedMultiplicity"]!],
    [$["OwnedMultiplicity"]!],
    [$["Name"]!, $["ID"]!, $["UNRESTRICTED_NAME"]!],
    [
      $["GlobalQualification"]!,
      $["_GlobalQualification"]!,
      $["OwnedReferenceSubsetting"]!,
      $["ID"]!,
      $["UNRESTRICTED_NAME"]!,
    ],
    [$["GlobalQualification"]!, $["OwnedReferenceSubsetting"]!],
    [$["_GlobalQualification"]!, $["OwnedReferenceSubsetting"]!],
    [$["_GlobalQualification"]!, $["_PrefixMetadataAnnotation"]!, $["_usage_modifier"]!],
    [$["OwnedReferenceSubsetting"]!],
    [$["PayloadFeature"]!, $["FlowEndMember"]!],
    [$["TransitionUsage"]!, $["_UsageDeclaration"]!, $["ID"]!, $["UNRESTRICTED_NAME"]!],
    // Binary & arithmetic operator associativity/precedence lookahead groups
    [
      $["MultiplicativeExpression"]!,
      $["AdditiveExpression"]!,
      $["RelationalExpression"]!,
      $["EqualityExpression"]!,
      $["ClassificationTestExpression"]!,
      $["CastExpression"]!,
      $["UnaryExpression"]!,
      $["RangeExpression"]!,
      $["_NullCoalescingTail"]!,
      $["_ImpliesTail"]!,
      $["_OrTail"]!,
      $["_XorTail"]!,
      $["_AndTail"]!,
      $["ImpliesExpressionMember"]!,
      $["XorExpressionMember"]!,
      $["EqualityExpressionMember"]!,
      $["ExponentiationExpression"]!,
      $["XorExpression"]!,
      $["ImpliesExpression"]!,
      $["AndExpression"]!,
      $["OrExpression"]!,
      $["OwnedExpression"]!,
      $["CastOperator"]!,
      $["MultiplicativeOperator"]!,
      $["AdditiveOperator"]!,
      $["RelationalOperator"]!,
      $["EqualityOperator"]!,
      $["ExponentiationOperator"]!,
      $["ClassificationTestOperator"]!,
    ],
    [$["_OptConnectorEndName"]!, $["ID"]!, $["UNRESTRICTED_NAME"]!],
    [$["_OptVisibility"]!, $["_OptEmptySuccession"]!, $["_OptPrefixMetadataMembers"]!, $["VisibilityIndicator"]!],
    [$["_OptUsageModifiers"]!, $["ConditionalExpression"]!],
    [$["_OptUsageModifiers"]!, $["_usage_modifier"]!],
    [$["_OptVisibility"]!, $["_OptRef"]!],
    [$["_OptUsageModifiers"]!, $["_OptActionPrefix"]!],
  ],

  word: ($) => $["ID"]!,

  rules: {
    // =====================================================================
    // ROOT
    // =====================================================================

    RootNamespace: ($) => repeat($["_PackageBodyElement"]!),

    _PackageBodyElement: ($) =>
      choice(
        $["PackageMember"]!,
        $["ElementFilterMember"]!,
        $["AliasMember"]!,
        $["Import"]!,
        $["AnnotatingMember"]!,
        $["KermlDisjoining"]!,
        $["KermlSpecialization"]!,
        $["KermlConjugation"]!,
        $["KermlFeatureInverting"]!,
        $["KermlTypeFeaturing"]!,
      ),

    // =====================================================================
    // BASIC ELEMENTS
    // =====================================================================

    _Identification: ($) =>
      choice(
        seq("<", field("declaredShortName", $["Name"]!), ">", optional(field("declaredName", $["Name"]!))),
        field("declaredName", $["Name"]!),
      ),

    _RelationshipBody: ($) => choice(";", seq("{", repeat($["OwnedAnnotation"]!), "}")),

    _KermlRelationshipBody: ($) =>
      choice(";", seq("{", repeat(choice($["OwnedAnnotation"]!, $["PackageMember"]!)), "}")),

    // =====================================================================
    // VISIBILITY
    // =====================================================================

    VisibilityIndicator: () => choice("public", "private", "protected"),
    _OptVisibility: ($) => optional($["VisibilityIndicator"]!),
    _OptEmptySuccession: ($) => optional($["EmptySuccessionMember"]!),
    _OptPrefixMetadataMembers: ($) => repeat($["PrefixMetadataMember"]!),
    _OptUsageModifiers: ($) => repeat($["_usage_modifier"]!),

    // =====================================================================
    // DEPENDENCIES
    // =====================================================================

    _OptFrom: ($) => optional(seq(optional($["_Identification"]!), "from")),

    Dependency: ($) =>
      seq(
        repeat($["PrefixMetadataAnnotation"]!),
        "dependency",
        $["_OptFrom"]!,
        field("client", $["QualifiedName"]!),
        repeat(seq(",", field("client", $["QualifiedName"]!))),
        "to",
        field("supplier", $["QualifiedName"]!),
        repeat(seq(",", field("supplier", $["QualifiedName"]!))),
        $["_KermlRelationshipBody"]!,
      ),

    // =====================================================================
    // ANNOTATIONS
    // =====================================================================

    Annotation: ($) =>
      ref({
        syntax: field("annotatedElement", $["QualifiedName"]!),
        name: (self: SysmlRuleSelf) => self["annotatedElement"],
        targetKinds: ["Element"],
        resolve: "qualified",
      }),

    OwnedAnnotation: ($) => field("ownedRelatedElement", $["_AnnotatingElement"]!),

    AnnotatingMember: ($) => field("ownedRelatedElement", $["_AnnotatingElement"]!),

    _AnnotatingElement: ($) =>
      choice($["Comment"]!, $["Documentation"]!, $["TextualRepresentation"]!, $["MetadataUsage"]!),

    Comment: ($) =>
      seq(
        choice(
          seq(
            "comment",
            optional($["_Identification"]!),
            optional(seq("about", $["Annotation"]!, repeat(seq(",", $["Annotation"]!)))),
            optional(seq("locale", field("locale", $["STRING_VALUE"]!))),
            optional(field("body", choice($["REGULAR_COMMENT"]!, $["STRING_VALUE"]!))),
          ),
          seq(
            "locale",
            field("locale", $["STRING_VALUE"]!),
            optional(field("body", choice($["REGULAR_COMMENT"]!, $["STRING_VALUE"]!))),
          ),
          field("body", choice($["REGULAR_COMMENT"]!, $["STRING_VALUE"]!)),
        ),
        optional(";"),
      ),

    Documentation: ($) =>
      seq(
        choice(
          seq(
            "doc",
            optional($["_Identification"]!),
            optional(seq("locale", field("locale", $["STRING_VALUE"]!))),
            field("body", choice($["REGULAR_COMMENT"]!, $["STRING_VALUE"]!)),
          ),
          seq("doc", optional($["_Identification"]!), optional(seq("locale", field("locale", $["STRING_VALUE"]!)))),
        ),
        optional(";"),
      ),

    TextualRepresentation: ($) =>
      seq(
        optional(seq("rep", optional($["_Identification"]!))),
        "language",
        field("language", $["STRING_VALUE"]!),
        optional(field("body", choice($["REGULAR_COMMENT"]!, $["STRING_VALUE"]!))),
        optional(";"),
      ),

    // =====================================================================
    // METADATA
    // =====================================================================

    _OptShortName: ($) => optional(seq("<", field("declaredShortName", $["Name"]!), ">")),

    PrefixMetadataAnnotation: ($) => seq("#", field("ownedRelatedElement", $["PrefixMetadataUsage"]!)),

    PrefixMetadataMember: ($) => seq("#", field("ownedRelatedElement", $["PrefixMetadataUsage"]!)),

    PrefixMetadataUsage: ($) => field("ownedRelationship", $["MetadataTyping"]!),

    _OptMetadataDecl: ($) =>
      optional(
        choice(
          seq($["_Identification"]!, optional(choice(":", seq("defined", "by")))),
          choice(":", seq("defined", "by")),
        ),
      ),

    MetadataUsage: ($) =>
      def({
        syntax: seq(
          $["_OptPrefixMetadataMembers"]!,
          choice("metadata", "@"),
          $["_OptMetadataDecl"]!,
          field("ownedRelationship", $["MetadataTyping"]!),
          optional(seq("about", $["Annotation"]!, repeat(seq(",", $["Annotation"]!)))),
          $["_MetadataBody"]!,
        ),
        symbol: usageAttrs("metadata"),
        queries: usageQueries,
        model: usageModel,
        lints: usageLints,
      }),

    MetadataTyping: ($) =>
      ref({
        syntax: field("type", $["QualifiedName"]!),
        name: (self: SysmlRuleSelf) => self["type"],
        targetKinds: ["Metaclass"],
        resolve: "qualified",
      }),

    _MetadataBody: ($) =>
      choice(
        ";",
        seq(
          "{",
          repeat(choice($["DefinitionMember"]!, $["MetadataBodyUsageMember"]!, $["AliasMember"]!, $["Import"]!)),
          "}",
        ),
      ),

    MetadataBodyUsageMember: ($) => field("ownedRelatedElement", $["MetadataBodyUsage"]!),

    _OptRef: () => optional("ref"),

    MetadataBodyUsage: ($) =>
      seq(
        $["_OptRef"]!,
        optional(choice(":>>", "redefines")),
        field("ownedRelationship", $["OwnedRedefinition"]!),
        optional($["_FeatureSpecializationPart"]!),
        optional($["_ValuePart"]!),
        $["_MetadataBody"]!,
      ),

    MetadataDefinition: ($) =>
      def({
        syntax: seq($["_OptUsageModifiers"]!, "metadata", "def", $["_Definition"]!),
        symbol: defAttrs("metadata"),
        queries: definitionStructuralQueries,
        model: definitionModel,
        lints: definitionLints,
      }),

    // =====================================================================
    // PACKAGES
    // =====================================================================

    Package: ($) =>
      def({
        syntax: seq(
          $["_OptUsageModifiers"]!,
          "package",
          optional(semanticToken("namespace", $["_Identification"]!, ["declaration"])),
          field("body", $["_PackageBody"]!),
        ),
        symbol: (self: SysmlRuleSelf) => ({
          kind: "Package",
          name: self.declaredName,
          exports: ["body"],
        }),
        queries: packageTraceabilityQueries,
        model: packageTraceabilityModel,
        lints: packageTraceabilityLints,
        graphics: () => sysmlGroupGraphics({ fill: "#f8fafc", stroke: "#475569", tabText: "package" }),
      }),

    LibraryPackage: ($) =>
      def({
        syntax: seq(
          optional(field("isStandard", "standard")),
          "library",
          $["_OptUsageModifiers"]!,
          "package",
          optional(semanticToken("namespace", $["_Identification"]!, ["declaration"])),
          field("body", $["_PackageBody"]!),
        ),
        symbol: (self: SysmlRuleSelf) => ({
          kind: "Package",
          name: self.declaredName,
          exports: ["body"],
          attributes: { isStandard: self.isStandard },
        }),
        queries: packageTraceabilityQueries,
        model: packageTraceabilityModel,
        lints: packageTraceabilityLints,
        graphics: () => sysmlGroupGraphics({ fill: "#f8fafc", stroke: "#475569", tabText: "library" }),
      }),

    _PackageBody: ($) => choice(";", seq("{", repeat($["_PackageBodyElement"]!), "}")),

    PackageMember: ($) =>
      seq(
        $["_OptVisibility"]!,
        choice(
          field("ownedRelatedElement", $["_DefinitionElement"]!),
          field("ownedRelatedElement", $["_UsageElement"]!),
        ),
      ),

    ElementFilterMember: ($) =>
      seq($["_OptVisibility"]!, "filter", field("ownedRelatedElement", $["OwnedExpression"]!), ";"),

    AliasMember: ($) =>
      def({
        syntax: seq(
          $["_OptVisibility"]!,
          "alias",
          optional(seq("<", field("memberShortName", $["Name"]!), ">")),
          optional(field("memberName", $["Name"]!)),
          "for",
          ref({
            syntax: field("memberElement", $["QualifiedName"]!),
            name: (self: SysmlRuleSelf) => self["memberElement"],
            targetKinds: ["Element"],
            resolve: "qualified",
          }),
          $["_RelationshipBody"]!,
        ),
        symbol: (self: SysmlRuleSelf) => ({ kind: "Alias", name: self["memberName"] }),
        model: {
          name: "AliasNode" as const,
          visitable: true,
        },
        lints: aliasLints,
      }),

    // =====================================================================
    // IMPORTS
    // =====================================================================

    _ImportPrefix: ($) => seq($["_OptVisibility"]!, "import", optional(field("isImportAll", "all"))),

    Import: ($) => seq(choice($["MembershipImport"]!, $["NamespaceImport"]!), $["_RelationshipBody"]!),

    MembershipImport: ($) =>
      def({
        syntax: seq($["_ImportPrefix"]!, $["_ImportedMembership"]!),
        symbol: (self: SysmlRuleSelf) => ({
          kind: "Import",
          name: self["importedMembership"],
          attributes: {
            isImportAll: self.isImportAll,
            isRecursive: self.isRecursive,
          },
        }),
        model: importModel,
        lints: importLints,
      }),

    _ImportedMembership: ($) =>
      seq(
        ref({
          syntax: field("importedMembership", $["QualifiedName"]!),
          name: (self: SysmlRuleSelf) => self["importedMembership"],
          targetKinds: ["Membership"],
          resolve: "qualified",
        }),
        optional(seq("::", field("isRecursive", "**"))),
      ),

    NamespaceImport: ($) =>
      def({
        syntax: seq(
          $["_ImportPrefix"]!,
          choice($["_ImportedNamespace"]!, field("ownedRelatedElement", $["FilterPackage"]!)),
        ),
        symbol: (self: SysmlRuleSelf) => ({
          kind: "Import",
          name: self.importedNamespace,
          attributes: {
            isImportAll: self.isImportAll,
            isRecursive: self.isRecursive,
          },
        }),
        model: importModel,
        lints: importLints,
      }),

    _ImportedNamespace: ($) =>
      seq(
        ref({
          syntax: field("importedNamespace", $["QualifiedName"]!),
          name: (self: SysmlRuleSelf) => self.importedNamespace,
          targetKinds: ["Namespace"],
          resolve: "qualified",
        }),
        "::",
        "*",
        optional(seq("::", field("isRecursive", "**"))),
      ),

    FilterPackage: ($) => seq($["FilterPackageImport"]!, repeat1($["FilterPackageMember"]!)),

    FilterPackageImport: ($) => choice($["FilterPackageMembershipImport"]!, $["FilterPackageNamespaceImport"]!),

    FilterPackageMembershipImport: ($) => $["_ImportedMembership"]!,
    FilterPackageNamespaceImport: ($) => $["_ImportedNamespace"]!,

    FilterPackageMember: ($) => seq("[", field("ownedRelatedElement", $["OwnedExpression"]!), "]"),

    // =====================================================================
    // DEFINITION & USAGE ELEMENTS (dispatch)
    // =====================================================================

    _DefinitionElement: ($) =>
      choice(
        $["Package"]!,
        $["LibraryPackage"]!,
        $["Dependency"]!,
        $["AttributeDefinition"]!,
        $["EnumerationDefinition"]!,
        $["OccurrenceDefinition"]!,
        $["ItemDefinition"]!,
        $["MetadataDefinition"]!,
        $["PartDefinition"]!,
        $["ConnectionDefinition"]!,
        $["FlowDefinition"]!,
        $["InterfaceDefinition"]!,
        $["AllocationDefinition"]!,
        $["PortDefinition"]!,
        $["ActionDefinition"]!,
        $["CalculationDefinition"]!,
        $["StateDefinition"]!,
        $["ConstraintDefinition"]!,
        $["RequirementDefinition"]!,
        $["ConcernDefinition"]!,
        $["CaseDefinition"]!,
        $["AnalysisCaseDefinition"]!,
        $["VerificationCaseDefinition"]!,
        $["UseCaseDefinition"]!,
        $["ViewDefinition"]!,
        $["ViewpointDefinition"]!,
        $["RenderingDefinition"]!,
        $["IndividualDefinition"]!,
        $["UserDefinedDefinition"]!,
        $["KermlClassifierDefinition"]!,
        $["KermlTypeDefinition"]!,
        $["KermlDataTypeDefinition"]!,
        $["KermlClassDefinition"]!,
        $["KermlStructureDefinition"]!,
        $["KermlAssociationDefinition"]!,
        $["KermlInteractionDefinition"]!,
        $["KermlBehaviorDefinition"]!,
        $["KermlFunctionDefinition"]!,
        $["KermlPredicateDefinition"]!,
        $["KermlMetaclassDefinition"]!,
        $["KermlMultiplicityDefinition"]!,
      ),

    _UsageElement: ($) => choice($["_NonOccurrenceUsageElement"]!, $["_OccurrenceUsageElement"]!),

    _NonOccurrenceUsageElement: ($) =>
      choice(
        $["DefaultReferenceUsage"]!,
        $["ReferenceUsage"]!,
        $["AttributeUsage"]!,
        $["EnumerationUsage"]!,
        $["BindingConnectorAsUsage"]!,
        $["SuccessionAsUsage"]!,
        $["KermlFeatureUsage"]!,
        $["KermlConnectorUsage"]!,
        $["KermlStepUsage"]!,
        $["KermlExprUsage"]!,
      ),

    _OccurrenceUsageElement: ($) => choice($["_StructureUsageElement"]!, $["_BehaviorUsageElement"]!),

    _StructureUsageElement: ($) =>
      choice(
        $["OccurrenceUsage"]!,
        $["EventOccurrenceUsage"]!,
        $["ItemUsage"]!,
        $["PartUsage"]!,
        $["PortUsage"]!,
        $["ConnectionUsage"]!,
        $["InterfaceUsage"]!,
        $["AllocationUsage"]!,
        $["FlowUsage"]!,
        $["SuccessionFlowUsage"]!,
        $["ViewUsage"]!,
        $["RenderingUsage"]!,
      ),

    _BehaviorUsageElement: ($) =>
      choice(
        $["ActionUsage"]!,
        $["CalculationUsage"]!,
        $["StateUsage"]!,
        $["ConstraintUsage"]!,
        $["RequirementUsage"]!,
        $["ConcernUsage"]!,
        $["CaseUsage"]!,
        $["AnalysisCaseUsage"]!,
        $["VerificationCaseUsage"]!,
        $["UseCaseUsage"]!,
        $["ViewpointUsage"]!,
        $["PerformActionUsage"]!,
        $["ExhibitStateUsage"]!,
        $["IncludeUseCaseUsage"]!,
        $["AssertConstraintUsage"]!,
        $["SatisfyRequirementUsage"]!,
      ),

    // =====================================================================
    // CLASSIFIERS — Subclassification
    // =====================================================================

    _SubclassificationPart: ($) =>
      seq(choice(":>", "specializes"), $["OwnedSubclassification"]!, repeat(seq(",", $["OwnedSubclassification"]!))),

    OwnedSubclassification: ($) =>
      ref({
        syntax: semanticToken("type", field("superclassifier", $["QualifiedName"]!)),
        name: (self: SysmlRuleSelf) => self["superclassifier"],
        targetKinds: ["Classifier"],
        resolve: "qualified",
      }),

    // =====================================================================
    // FEATURES
    // =====================================================================

    _FeatureDeclaration: ($) =>
      choice(
        seq(
          semanticToken("parameter", $["_Identification"]!, ["declaration"]),
          optional($["_FeatureSpecializationPart"]!),
        ),
        $["_FeatureSpecializationPart"]!,
      ),

    _FeatureSpecializationPart: ($) => repeat1(choice($["_FeatureSpecialization"]!, $["_MultiplicityPart"]!)),

    _MultiplicityPart: ($) =>
      choice(
        $["OwnedMultiplicity"]!,
        seq(
          optional($["OwnedMultiplicity"]!),
          choice(
            seq(field("isOrdered", "ordered"), optional(field("isNonunique", "nonunique"))),
            seq(field("isNonunique", "nonunique"), optional(field("isOrdered", "ordered"))),
          ),
        ),
      ),

    _FeatureSpecialization: ($) =>
      choice(
        $["_Typings"]!,
        $["_Subsettings"]!,
        $["_References"]!,
        $["_Crosses"]!,
        $["_Redefinitions"]!,
        $["_Chains"]!,
        $["_Inverting"]!,
        $["_Featuring"]!,
        $["_FeatureConjugation"]!,
        $["_FeatureTypeRelationships"]!,
      ),

    _Chains: ($) => seq("chains", $["OwnedSubsetting"]!, repeat(seq(",", $["OwnedSubsetting"]!))),
    _Inverting: ($) => seq("inverse", "of", $["OwnedReferenceSubsetting"]!),
    _Featuring: ($) => seq("featured", "by", $["FeatureTyping"]!, repeat(seq(",", $["FeatureTyping"]!))),
    _FeatureConjugation: ($) => seq(choice("conjugates", "~"), $["OwnedSubsetting"]!),
    _FeatureTypeRelationships: ($) =>
      seq(
        choice("unions", "intersects", "differences", seq("disjoint", "from")),
        $["OwnedSubsetting"]!,
        repeat(seq(",", $["OwnedSubsetting"]!)),
      ),

    _Typings: ($) =>
      seq(
        choice(":", seq("defined", "by"), seq("typed", "by")),
        $["FeatureTyping"]!,
        repeat(seq(",", $["FeatureTyping"]!)),
      ),

    _Subsettings: ($) =>
      seq(choice(":>", "subsets", "subset"), $["OwnedSubsetting"]!, repeat(seq(",", $["OwnedSubsetting"]!))),

    _References: ($) => seq(choice("::>", "references"), $["OwnedReferenceSubsetting"]!),

    _Crosses: ($) => seq(choice("=>", "crosses"), $["OwnedCrossSubsetting"]!),

    _Redefinitions: ($) =>
      seq(choice(":>>", "redefines", "redefine"), $["OwnedRedefinition"]!, repeat(seq(",", $["OwnedRedefinition"]!))),

    FeatureTyping: ($) => choice($["OwnedFeatureTyping"]!, $["ConjugatedPortTyping"]!),

    OwnedFeatureTyping: ($) =>
      choice(
        ref({
          syntax: semanticToken("type", field("type", $["QualifiedName"]!)),
          name: (self: SysmlRuleSelf) => self["type"],
          targetKinds: ["Type"],
          resolve: "qualified",
        }),
        field("ownedRelatedElement", $["OwnedFeatureChain"]!),
      ),

    OwnedSubsetting: ($) =>
      choice(
        ref({
          syntax: field("subsettedFeature", $["QualifiedName"]!),
          name: (self: SysmlRuleSelf) => self["subsettedFeature"],
          targetKinds: ["Feature"],
          resolve: "qualified",
        }),
        field("ownedRelatedElement", $["OwnedFeatureChain"]!),
      ),

    OwnedReferenceSubsetting: ($) =>
      choice(
        ref({
          syntax: field("referencedFeature", $["QualifiedName"]!),
          name: (self: SysmlRuleSelf) => self["referencedFeature"],
          targetKinds: ["Feature"],
          resolve: "qualified",
        }),
        field("ownedRelatedElement", $["OwnedFeatureChain"]!),
      ),

    OwnedCrossSubsetting: ($) =>
      choice(
        ref({
          syntax: field("crossedFeature", $["QualifiedName"]!),
          name: (self: SysmlRuleSelf) => self["crossedFeature"],
          targetKinds: ["Feature"],
          resolve: "qualified",
        }),
        field("ownedRelatedElement", $["OwnedFeatureChain"]!),
      ),

    OwnedRedefinition: ($) =>
      choice(
        ref({
          syntax: field("redefinedFeature", $["QualifiedName"]!),
          name: (self: SysmlRuleSelf) => self["redefinedFeature"],
          targetKinds: ["Feature"],
          resolve: "qualified",
        }),
        field("ownedRelatedElement", $["OwnedFeatureChain"]!),
      ),

    // =====================================================================
    // MULTIPLICITY
    // =====================================================================

    OwnedMultiplicity: ($) => field("ownedRelatedElement", $["MultiplicityRange"]!),

    MultiplicityRange: ($) =>
      seq(
        "[",
        field("lowerBound", $["MultiplicityExpressionMember"]!),
        optional(seq("..", field("upperBound", $["MultiplicityExpressionMember"]!))),
        "]",
      ),

    MultiplicityExpressionMember: ($) =>
      field("ownedRelatedElement", choice($["_LiteralExpression"]!, $["FeatureReferenceExpression"]!)),

    // =====================================================================
    // DEFINITIONS
    // =====================================================================

    _Definition: ($) =>
      seq(
        optional(semanticToken("class", $["_Identification"]!, ["declaration"])),
        optional($["_SubclassificationPart"]!),
        $["_DefinitionBody"]!,
      ),

    _DefinitionBody: ($) => choice(";", seq("{", repeat($["_DefinitionBodyItem"]!), "}")),

    _DefinitionBodyItem: ($) =>
      choice(
        $["DefinitionMember"]!,
        $["VariantUsageMember"]!,
        $["NonOccurrenceUsageMember"]!,
        seq($["_OptEmptySuccession"]!, $["OccurrenceUsageMember"]!),
        $["AliasMember"]!,
        $["Import"]!,
        $["AnnotatingMember"]!,
        $["KermlDisjoining"]!,
        $["KermlSpecialization"]!,
        $["KermlConjugation"]!,
        $["KermlFeatureInverting"]!,
        $["KermlTypeFeaturing"]!,
      ),

    DefinitionMember: ($) => seq($["_OptVisibility"]!, field("ownedRelatedElement", $["_DefinitionElement"]!)),

    VariantUsageMember: ($) => seq($["_OptVisibility"]!, "variant", field("ownedRelatedElement", $["_UsageElement"]!)),

    NonOccurrenceUsageMember: ($) =>
      seq($["_OptVisibility"]!, field("ownedRelatedElement", $["_NonOccurrenceUsageElement"]!)),

    OccurrenceUsageMember: ($) =>
      seq($["_OptVisibility"]!, field("ownedRelatedElement", $["_OccurrenceUsageElement"]!)),

    // =====================================================================
    // USAGES
    // =====================================================================
    // Single shared modifier rule — avoids per-rule repeat() conflicts
    _usage_modifier: ($) =>
      choice(
        seq(field("isEnd", "end"), optional(seq(optional($["Name"]!), $["_FeatureSpecializationPart"]!))),
        field("direction", "in"),
        field("direction", "out"),
        field("direction", "inout"),
        field("isDerived", "derived"),
        field("isAbstract", "abstract"),
        field("isVariation", "variation"),
        field("isConstant", "constant"),
        field("isConstant", "const"),
        field("isConstant", "readonly"),
        field("isOrdered", "ordered"),
        field("isNonunique", "nonunique"),
        field("isRef", "ref"),
        field("isRedefine", "redefine"),
        field("isRedefine", "redefines"),
        field("isSubsetting", "subset"),
        field("isSubsetting", "subsets"),
        "var",
        "composite",
        "portion",
        "member",
        "individual",
        "snapshot",
        "timeslice",
        $["PrefixMetadataMember"]!,
      ),

    _UsageDeclaration: ($) => $["_FeatureDeclaration"]!,

    _UsageCompletion: ($) => seq(optional($["_ValuePart"]!), $["_DefinitionBody"]!),

    _Usage: ($) => seq(optional($["_UsageDeclaration"]!), $["_UsageCompletion"]!),

    _ValuePart: ($) => $["FeatureValue"]!,

    FeatureValue: ($) =>
      seq(
        choice(
          "=",
          field("isInitial", ":="),
          seq(field("isDefault", "default"), optional(choice("=", field("isInitial", ":=")))),
        ),
        field("ownedRelatedElement", $["OwnedExpression"]!),
      ),

    // =====================================================================
    // REFERENCE USAGES
    // =====================================================================

    DefaultReferenceUsage: ($) =>
      def({
        syntax: seq(
          $["_OptUsageModifiers"]!,
          $["_UsageDeclaration"]!,
          optional($["_ValuePart"]!),
          $["_DefinitionBody"]!,
        ),
        symbol: usageAttrs("ref"),
        queries: usageQueries,
        model: usageModel,
        lints: usageLints,
      }),

    ReferenceUsage: ($) =>
      def({
        syntax: seq(
          $["_OptUsageModifiers"]!,
          "ref",
          optional($["_UsageDeclaration"]!),
          optional(
            choice(
              seq($["_ValuePart"]!, optional($["_ParameterList"]!)),
              seq($["_ParameterList"]!, optional($["_FeatureSpecializationPart"]!), optional($["_ValuePart"]!)),
            ),
          ),
          $["_DefinitionBody"]!,
        ),
        symbol: usageAttrs("ref"),
        queries: usageQueries,
        model: usageModel,
        lints: usageLints,
      }),

    // =====================================================================
    // ATTRIBUTES
    // =====================================================================

    AttributeDefinition: ($) =>
      def({
        syntax: seq($["_OptUsageModifiers"]!, "attribute", "def", $["_Definition"]!),
        symbol: defAttrs("attribute"),
        queries: definitionStructuralQueries,
        model: definitionModel,
        lints: definitionLints,
        graphics: () => sysmlNodeGraphics({ stereotype: "attribute def", fill: "#fce4ec", stroke: "#e91e63" }),
      }),

    AttributeUsage: ($) =>
      def({
        syntax: seq($["_OptUsageModifiers"]!, "attribute", $["_Usage"]!),
        symbol: usageAttrs("attribute"),
        queries: usageQueries,
        model: usageModel,
        lints: usageLints,
        graphics: () => sysmlUsageGraphics({ stereotype: "attribute", fill: "#fce4ec", stroke: "#f48fb1" }),
      }),

    // =====================================================================
    // ENUMERATIONS
    // =====================================================================

    EnumerationDefinition: ($) =>
      def({
        syntax: seq(
          $["_OptUsageModifiers"]!,
          "enum",
          "def",
          optional($["_Identification"]!),
          optional($["_SubclassificationPart"]!),
          field("body", $["_EnumerationBody"]!),
        ),
        symbol: (self: SysmlRuleSelf) => ({ kind: "Enumeration", name: self.declaredName, exports: ["body"] }),
        queries: definitionStructuralQueries,
        model: {
          name: "EnumerationNode" as const,
          visitable: true,
          specializable: true,
          properties: { isAbstract: "boolean" as const },
          queryTypes: {
            members: "SemanticNode[]" as const,
            ownedDefinitions: "DefinitionNode[]" as const,
            ownedUsages: "UsageNode[]" as const,
            imports: "SemanticNode[]" as const,
          },
        },
        lints: definitionLints,
        graphics: () => sysmlNodeGraphics({ stereotype: "enum def", fill: "#f3e5f5", stroke: "#7b1fa2" }),
      }),

    _EnumerationBody: ($) =>
      choice(";", seq("{", repeat(choice($["AnnotatingMember"]!, $["EnumerationUsageMember"]!)), "}")),

    EnumerationUsageMember: ($) => seq($["_OptVisibility"]!, field("ownedRelatedElement", $["EnumeratedValue"]!)),

    EnumeratedValue: ($) =>
      def({
        syntax: seq($["_OptUsageModifiers"]!, optional("enum"), $["_Usage"]!),
        symbol: (self: SysmlRuleSelf) => ({ kind: "EnumerationValue", name: self.declaredName }),
        model: {
          name: "EnumerationValueNode" as const,
          visitable: true,
        },
        lints: enumValueLints,
      }),

    EnumerationUsage: ($) =>
      def({
        syntax: seq($["_OptUsageModifiers"]!, "enum", $["_Usage"]!),
        symbol: usageAttrs("enumeration"),
        queries: usageQueries,
        model: usageModel,
        lints: usageLints,
      }),

    // =====================================================================
    // OCCURRENCES
    // =====================================================================

    OccurrenceDefinition: ($) =>
      def({
        syntax: seq($["_OptUsageModifiers"]!, "occurrence", "def", $["_Definition"]!),
        symbol: defAttrs("occurrence"),
        queries: definitionStructuralQueries,
        model: definitionModel,
        lints: definitionLints,
        graphics: () => sysmlNodeGraphics({ stereotype: "occurrence def", fill: "#f5f5f5", stroke: "#616161" }),
      }),

    IndividualDefinition: ($) =>
      def({
        syntax: seq($["_OptUsageModifiers"]!, "individual", "def", $["_Definition"]!),
        symbol: defAttrs("occurrence"),
        queries: definitionStructuralQueries,
        model: definitionModel,
        lints: definitionLints,
      }),

    UserDefinedDefinition: ($) =>
      def({
        syntax: seq($["_OptUsageModifiers"]!, "def", $["_Definition"]!),
        symbol: defAttrs("part"),
        queries: definitionStructuralQueries,
        model: definitionModel,
        lints: definitionLints,
      }),

    OccurrenceUsage: ($) =>
      def({
        syntax: seq($["_OptUsageModifiers"]!, choice("occurrence", "timeslice", "snapshot"), $["_Usage"]!),
        symbol: usageAttrs("occurrence"),
        queries: usageQueries,
        model: usageModel,
        lints: usageLints,
      }),

    EventOccurrenceUsage: ($) =>
      def({
        syntax: seq(
          $["_OptUsageModifiers"]!,
          "event",
          choice(
            seq("occurrence", optional($["_UsageDeclaration"]!)),
            seq($["OwnedReferenceSubsetting"]!, optional($["_FeatureSpecializationPart"]!)),
            $["_UsageDeclaration"]!,
          ),
          optional($["_ValuePart"]!),
          $["_DefinitionBody"]!,
        ),
        symbol: usageAttrs("occurrence"),
        queries: usageQueries,
        model: usageModel,
        lints: usageLints,
      }),

    // =====================================================================
    // KERML CLASSIFIERS, FEATURES & CONNECTORS
    // =====================================================================

    _KermlTypeRelationship: ($) =>
      choice(
        $["_SubclassificationPart"]!,
        seq("disjoint", "from", $["OwnedSubclassification"]!, repeat(seq(",", $["OwnedSubclassification"]!))),
        seq("unions", $["OwnedSubclassification"]!, repeat(seq(",", $["OwnedSubclassification"]!))),
        seq("intersects", $["OwnedSubclassification"]!, repeat(seq(",", $["OwnedSubclassification"]!))),
        seq("differences", $["OwnedSubclassification"]!, repeat(seq(",", $["OwnedSubclassification"]!))),
        seq(choice("conjugates", "~"), $["OwnedSubclassification"]!),
      ),

    _KermlDefinitionHeader: ($) =>
      seq(
        optional(field("isSufficient", "all")),
        optional(semanticToken("class", $["_Identification"]!, ["declaration"])),
        optional($["OwnedMultiplicity"]!),
        repeat($["_KermlTypeRelationship"]!),
      ),

    KermlClassifierDefinition: ($) =>
      def({
        syntax: seq($["_OptUsageModifiers"]!, "classifier", $["_KermlDefinitionHeader"]!, $["_DefinitionBody"]!),
        symbol: defAttrs("classifier"),
        queries: definitionStructuralQueries,
        model: definitionModel,
        lints: definitionLints,
      }),

    KermlTypeDefinition: ($) =>
      def({
        syntax: seq($["_OptUsageModifiers"]!, "type", $["_KermlDefinitionHeader"]!, $["_DefinitionBody"]!),
        symbol: defAttrs("type"),
        queries: definitionStructuralQueries,
        model: definitionModel,
        lints: definitionLints,
      }),

    KermlDataTypeDefinition: ($) =>
      def({
        syntax: seq($["_OptUsageModifiers"]!, "datatype", $["_KermlDefinitionHeader"]!, $["_DefinitionBody"]!),
        symbol: defAttrs("datatype"),
        queries: definitionStructuralQueries,
        model: definitionModel,
        lints: definitionLints,
      }),

    KermlClassDefinition: ($) =>
      def({
        syntax: seq($["_OptUsageModifiers"]!, "class", $["_KermlDefinitionHeader"]!, $["_DefinitionBody"]!),
        symbol: defAttrs("class"),
        queries: definitionStructuralQueries,
        model: definitionModel,
        lints: definitionLints,
      }),

    KermlStructureDefinition: ($) =>
      def({
        syntax: seq($["_OptUsageModifiers"]!, "struct", $["_KermlDefinitionHeader"]!, $["_DefinitionBody"]!),
        symbol: defAttrs("struct"),
        queries: definitionStructuralQueries,
        model: definitionModel,
        lints: definitionLints,
      }),

    KermlAssociationDefinition: ($) =>
      def({
        syntax: seq(
          $["_OptUsageModifiers"]!,
          "assoc",
          optional("struct"),
          $["_KermlDefinitionHeader"]!,
          $["_DefinitionBody"]!,
        ),
        symbol: defAttrs("assoc"),
        queries: definitionStructuralQueries,
        model: definitionModel,
        lints: definitionLints,
      }),

    KermlInteractionDefinition: ($) =>
      def({
        syntax: seq($["_OptUsageModifiers"]!, "interaction", $["_KermlDefinitionHeader"]!, $["_DefinitionBody"]!),
        symbol: defAttrs("interaction"),
        queries: definitionStructuralQueries,
        model: definitionModel,
        lints: definitionLints,
      }),

    KermlBehaviorDefinition: ($) =>
      def({
        syntax: seq(
          $["_OptUsageModifiers"]!,
          "behavior",
          $["_KermlDefinitionHeader"]!,
          optional($["_ParameterList"]!),
          $["_CalculationBody"]!,
        ),
        symbol: defAttrs("behavior"),
        queries: definitionStructuralQueries,
        model: definitionModel,
        lints: definitionLints,
      }),

    KermlFunctionDefinition: ($) =>
      def({
        syntax: seq(
          $["_OptUsageModifiers"]!,
          "function",
          $["_KermlDefinitionHeader"]!,
          optional($["_ParameterList"]!),
          $["_CalculationBody"]!,
        ),
        symbol: defAttrs("function"),
        queries: calculationQueries,
        model: calculationDefinitionModel,
        lints: calculationDefinitionLints,
      }),

    KermlPredicateDefinition: ($) =>
      def({
        syntax: seq(
          $["_OptUsageModifiers"]!,
          "predicate",
          $["_KermlDefinitionHeader"]!,
          optional($["_ParameterList"]!),
          $["_CalculationBody"]!,
        ),
        symbol: defAttrs("predicate"),
        queries: constraintDefinitionQueries,
        model: constraintDefinitionModel,
        lints: constraintDefinitionLints,
      }),

    KermlMetaclassDefinition: ($) =>
      def({
        syntax: seq($["_OptUsageModifiers"]!, "metaclass", $["_KermlDefinitionHeader"]!, $["_DefinitionBody"]!),
        symbol: defAttrs("metaclass"),
        queries: definitionStructuralQueries,
        model: definitionModel,
        lints: definitionLints,
      }),

    KermlMultiplicityDefinition: ($) =>
      def({
        syntax: seq(
          $["_OptUsageModifiers"]!,
          "multiplicity",
          optional($["_Identification"]!),
          optional($["OwnedMultiplicity"]!),
          optional($["_SubclassificationPart"]!),
          $["_DefinitionBody"]!,
        ),
        symbol: defAttrs("multiplicity"),
        queries: definitionStructuralQueries,
        model: definitionModel,
        lints: definitionLints,
      }),

    KermlFeatureUsage: ($) =>
      def({
        syntax: seq($["_OptUsageModifiers"]!, "feature", optional(field("isSufficient", "all")), $["_Usage"]!),
        symbol: usageAttrs("feature"),
        queries: usageQueries,
        model: usageModel,
        lints: usageLints,
      }),

    KermlConnectorUsage: ($) =>
      def({
        syntax: seq(
          $["_OptUsageModifiers"]!,
          "connector",
          optional(field("isSufficient", "all")),
          optional($["_UsageDeclaration"]!),
          optional($["_ValuePart"]!),
          optional(seq(optional(choice("from", "connect")), $["_ConnectorPart"]!)),
          $["_DefinitionBody"]!,
        ),
        symbol: usageAttrs("connector"),
        queries: usageQueries,
        model: usageModel,
        lints: connectionLints,
      }),

    KermlDisjoining: ($) =>
      seq(
        $["_OptVisibility"]!,
        optional(seq("disjoining", optional($["_Identification"]!))),
        "disjoint",
        $["OwnedSubsetting"]!,
        "from",
        $["OwnedSubsetting"]!,
        $["_KermlRelationshipBody"]!,
      ),

    KermlSpecialization: ($) =>
      seq(
        $["_OptVisibility"]!,
        optional(seq("specialization", optional($["_Identification"]!))),
        choice(
          seq(
            choice("subtype", "subclassifier"),
            $["OwnedSubsetting"]!,
            choice(":>", "specializes"),
            $["OwnedSubsetting"]!,
          ),
          seq("typing", $["OwnedSubsetting"]!, choice(":", seq("typed", "by")), $["FeatureTyping"]!),
          seq("subset", $["OwnedSubsetting"]!, choice(":>", "subsets"), $["OwnedSubsetting"]!),
          seq("redefinition", $["OwnedSubsetting"]!, choice(":>>", "redefines"), $["OwnedRedefinition"]!),
        ),
        $["_KermlRelationshipBody"]!,
      ),

    KermlConjugation: ($) =>
      seq(
        $["_OptVisibility"]!,
        optional(seq("conjugation", optional($["_Identification"]!))),
        "conjugate",
        $["OwnedSubsetting"]!,
        choice("conjugates", "~"),
        $["OwnedSubsetting"]!,
        $["_KermlRelationshipBody"]!,
      ),

    KermlFeatureInverting: ($) =>
      seq(
        $["_OptVisibility"]!,
        optional(seq("inverting", optional($["_Identification"]!))),
        "inverse",
        $["OwnedSubsetting"]!,
        "of",
        $["OwnedSubsetting"]!,
        $["_KermlRelationshipBody"]!,
      ),

    KermlTypeFeaturing: ($) =>
      seq(
        $["_OptVisibility"]!,
        "featuring",
        optional(seq(optional($["_Identification"]!), "of")),
        $["OwnedSubsetting"]!,
        "by",
        $["FeatureTyping"]!,
        $["_KermlRelationshipBody"]!,
      ),

    KermlStepUsage: ($) =>
      def({
        syntax: seq($["_OptUsageModifiers"]!, "step", optional(field("isSufficient", "all")), $["_Usage"]!),
        symbol: usageAttrs("step"),
        queries: usageQueries,
        model: usageModel,
        lints: usageLints,
      }),

    KermlExprUsage: ($) =>
      def({
        syntax: seq(
          $["_OptUsageModifiers"]!,
          choice("expr", "bool", "inv"),
          optional(field("isSufficient", "all")),
          optional($["_UsageDeclaration"]!),
          optional($["_ValuePart"]!),
          $["_CalculationBody"]!,
        ),
        symbol: usageAttrs("expr"),
        queries: calculationUsageQueries,
        model: calculationUsageModel,
        lints: usageLints,
      }),

    // =====================================================================
    // ITEMS
    // =====================================================================

    ItemDefinition: ($) =>
      def({
        syntax: seq($["_OptUsageModifiers"]!, "item", "def", $["_Definition"]!),
        symbol: defAttrs("item"),
        queries: definitionStructuralQueries,
        model: definitionModel,
        lints: definitionLints,
        graphics: () => sysmlNodeGraphics({ stereotype: "item def", fill: "#f0fdfa", stroke: "#0d9488" }),
      }),

    ItemUsage: ($) =>
      def({
        syntax: seq($["_OptUsageModifiers"]!, "item", $["_Usage"]!),
        symbol: usageAttrs("item"),
        queries: usageQueries,
        model: usageModel,
        lints: usageLints,
        graphics: () => sysmlUsageGraphics({ stereotype: "item", fill: "#f0fdfa", stroke: "#14b8a6" }),
      }),

    PartDefinition: ($) =>
      def({
        syntax: seq($["_OptUsageModifiers"]!, "part", "def", $["_Definition"]!),
        symbol: defAttrs("part"),
        queries: definitionStructuralQueries,
        model: definitionModel,
        lints: definitionLints,
        graphics: () =>
          sysmlNodeGraphics({ stereotype: "part def", fill: "#ecfdf5", stroke: "#059669", portQuery: "ownedPorts" }),
        diff: {
          ignore: ["annotationClause", "description"],
          breaking: ["isAbstract"],
        },
      }),

    PartUsage: ($) =>
      def({
        syntax: seq($["_OptUsageModifiers"]!, "part", $["_Usage"]!),
        symbol: usageAttrs("part"),
        queries: usageQueries,
        model: usageModel,
        lints: usageLints,
        graphics: () => sysmlUsageGraphics({ stereotype: "part", fill: "#ecfdf5", stroke: "#10b981" }),
      }),

    // =====================================================================
    // PORTS
    // =====================================================================

    PortDefinition: ($) =>
      def({
        syntax: seq($["_OptUsageModifiers"]!, "port", "def", $["_Definition"]!),
        symbol: defAttrs("port"),
        queries: definitionStructuralQueries,
        model: definitionModel,
        lints: definitionLints,
        graphics: () => sysmlNodeGraphics({ stereotype: "port def", fill: "#fff7ed", stroke: "#ea580c" }),
        diff: {
          ignore: ["annotationClause", "description"],
          breaking: ["direction"],
        },
      }),

    PortUsage: ($) =>
      def({
        syntax: seq($["_OptUsageModifiers"]!, "port", $["_Usage"]!),
        symbol: usageAttrs("port"),
        queries: usageQueries,
        model: usageModel,
        lints: usageLints,
        graphics: () => ({
          role: "port-owner" as const,
          node: {
            shape: "rect",
            markup: [
              { tagName: "rect", selector: "body" },
              { tagName: "text", selector: "label" },
            ],
            attrs: {
              body: { fill: "#ffffff", stroke: "#ea580c", strokeWidth: 1.5, rx: 0, ry: 0, width: 12, height: 12 },
              label: {
                text: "{{name}}",
                fill: "#334155",
                fontSize: 10,
                fontWeight: "500",
                refX: 0.5,
                refY: 18,
                textAnchor: "middle",
              },
            },
            size: { width: 12, height: 12 },
          },
        }),
      }),

    ConjugatedPortTyping: ($) =>
      seq(
        "~",
        ref({
          syntax: field("conjugatedPortDefinition", $["QualifiedName"]!),
          name: (self: SysmlRuleSelf) => self["conjugatedPortDefinition"],
          targetKinds: ["ConjugatedPortDefinition"],
          resolve: "qualified",
        }),
      ),

    // =====================================================================
    // CONNECTIONS
    // =====================================================================

    ConnectorEndMember: ($) => field("ownedRelatedElement", $["ConnectorEnd"]!),

    _OptConnectorEndName: ($) => optional(seq(field("declaredName", $["Name"]!), choice("::>", "references"))),

    ConnectorEnd: ($) =>
      seq(
        optional(field("ownedRelationship", $["OwnedMultiplicity"]!)),
        $["_OptConnectorEndName"]!,
        choice(
          $["OwnedReferenceSubsetting"]!,
          seq(choice("do", "accept"), repeat(seq(".", $["OwnedFeatureChaining"]!))),
        ),
      ),

    ConnectionDefinition: ($) =>
      def({
        syntax: seq($["_OptUsageModifiers"]!, "connection", "def", $["_Definition"]!),
        symbol: defAttrs("connection"),
        queries: definitionStructuralQueries,
        model: definitionModel,
        lints: definitionLints,
        graphics: () => sysmlNodeGraphics({ stereotype: "connection def", fill: "#eceff1", stroke: "#546e7a" }),
      }),

    ConnectionUsage: ($) =>
      def({
        syntax: seq(
          $["_OptUsageModifiers"]!,
          choice(
            seq(
              "connection",
              optional($["_UsageDeclaration"]!),
              optional($["_ValuePart"]!),
              optional(seq("connect", $["_ConnectorPart"]!)),
            ),
            seq("connect", $["_ConnectorPart"]!),
          ),
          $["_DefinitionBody"]!,
        ),
        symbol: usageAttrs("connection"),
        queries: usageQueries,
        model: usageModel,
        lints: connectionLints,
        graphics: () => sysmlEdgeGraphics({ stroke: "#546e7a", label: "«connect»", connector: "jumpover" }),
        diff: {
          identity: (self: SysmlRuleSelf) => self["name"] || `connection_${self["id"]}`,
        },
      }),

    _ConnectorPart: ($) => choice($["_BinaryConnectorPart"]!, $["_NaryConnectorPart"]!),

    _BinaryConnectorPart: ($) => seq($["ConnectorEndMember"]!, "to", $["ConnectorEndMember"]!),

    _NaryConnectorPart: ($) =>
      seq(
        "(",
        $["ConnectorEndMember"]!,
        ",",
        $["ConnectorEndMember"]!,
        repeat(seq(",", $["ConnectorEndMember"]!)),
        ")",
      ),

    BindingConnectorAsUsage: ($) =>
      def({
        syntax: seq(
          $["_OptUsageModifiers"]!,
          choice(
            seq(
              "binding",
              optional(field("isSufficient", "all")),
              optional($["_UsageDeclaration"]!),
              optional(seq(optional(choice("of", "bind")), $["ConnectorEndMember"]!, "=", $["ConnectorEndMember"]!)),
            ),
            seq("bind", $["ConnectorEndMember"]!, "=", $["ConnectorEndMember"]!),
          ),
          $["_DefinitionBody"]!,
        ),
        symbol: usageAttrs("binding"),
        queries: usageQueries,
        model: usageModel,
        lints: bindingConnectorLints,
        graphics: () => sysmlEdgeGraphics({ label: "«bind»", stroke: "#37474f", connector: "jumpover" }),
      }),

    _OptSuccessionDecl: ($) =>
      optional(seq("succession", optional(field("isSufficient", "all")), optional($["_UsageDeclaration"]!))),

    SuccessionAsUsage: ($) =>
      def({
        syntax: seq(
          $["_OptUsageModifiers"]!,
          choice(
            seq(
              "succession",
              optional(field("isSufficient", "all")),
              optional($["_UsageDeclaration"]!),
              optional(
                seq(
                  optional("first"),
                  $["ConnectorEndMember"]!,
                  optional(seq("if", field("guard", $["OwnedExpression"]!))),
                  "then",
                  $["ConnectorEndMember"]!,
                  optional(seq("if", field("guard", $["OwnedExpression"]!))),
                ),
              ),
            ),
            seq(
              optional("first"),
              $["ConnectorEndMember"]!,
              optional(seq("if", field("guard", $["OwnedExpression"]!))),
              "then",
              $["ConnectorEndMember"]!,
              optional(seq("if", field("guard", $["OwnedExpression"]!))),
            ),
          ),
          $["_DefinitionBody"]!,
        ),
        symbol: (self: SysmlRuleSelf) => ({
          ...usageAttrs("succession")(self),
          attributes: {
            ...usageAttrs("succession")(self).attributes,
            guard: self.guard,
          },
        }),
        queries: usageQueries,
        model: usageModel,
        lints: usageLints,
        graphics: () => sysmlEdgeGraphics({ label: "«succession»", stroke: "#455a64", strokeDasharray: "4 2" }),
      }),

    // =====================================================================
    // INTERFACES
    // =====================================================================

    InterfaceDefinition: ($) =>
      def({
        syntax: seq(
          $["_OptUsageModifiers"]!,
          "interface",
          "def",
          optional($["_Identification"]!),
          optional($["_SubclassificationPart"]!),
          $["_DefinitionBody"]!,
        ),
        symbol: defAttrs("interface"),
        queries: definitionStructuralQueries,
        model: definitionModel,
        lints: definitionLints,
        graphics: () => sysmlNodeGraphics({ stereotype: "interface def", fill: "#e0f2f1", stroke: "#00695c" }),
      }),

    InterfaceUsage: ($) =>
      def({
        syntax: seq(
          $["_OptUsageModifiers"]!,
          "interface",
          optional($["_UsageDeclaration"]!),
          optional($["_ValuePart"]!),
          optional(seq(optional("connect"), $["_ConnectorPart"]!)),
          $["_DefinitionBody"]!,
        ),
        symbol: usageAttrs("interface"),
        queries: usageQueries,
        model: usageModel,
        lints: usageLints,
        graphics: () => sysmlEdgeGraphics({ label: "«interface»", stroke: "#00695c" }),
      }),

    // =====================================================================
    // ALLOCATIONS
    // =====================================================================

    AllocationDefinition: ($) =>
      def({
        syntax: seq($["_OptUsageModifiers"]!, "allocation", "def", $["_Definition"]!),
        symbol: defAttrs("allocation"),
        queries: definitionStructuralQueries,
        model: definitionModel,
        lints: definitionLints,
        graphics: () => sysmlNodeGraphics({ stereotype: "allocation def", fill: "#e8eaf6", stroke: "#283593" }),
      }),

    AllocationUsage: ($) =>
      def({
        syntax: seq(
          $["_OptUsageModifiers"]!,
          choice(
            seq("allocation", optional($["_UsageDeclaration"]!), optional(seq("allocate", $["_ConnectorPart"]!))),
            seq("allocate", $["_ConnectorPart"]!),
          ),
          $["_DefinitionBody"]!,
        ),
        symbol: usageAttrs("allocation"),
        queries: allocationQueries,
        model: usageModel,
        lints: allocationLints,
        graphics: () => sysmlEdgeGraphics({ label: "«allocate»", stroke: "#283593", strokeDasharray: "6 3" }),
      }),

    // =====================================================================
    // FLOWS
    // =====================================================================

    FlowDefinition: ($) =>
      def({
        syntax: seq($["_OptUsageModifiers"]!, "flow", "def", $["_Definition"]!),
        symbol: defAttrs("flow"),
        queries: definitionStructuralQueries,
        model: definitionModel,
        lints: definitionLints,
        graphics: () => sysmlNodeGraphics({ stereotype: "flow def", fill: "#e1f5fe", stroke: "#01579b" }),
      }),

    FlowUsage: ($) =>
      def({
        syntax: seq(
          $["_OptUsageModifiers"]!,
          choice("flow", "message"),
          choice(
            seq($["FlowEndMember"]!, "to", $["FlowEndMember"]!),
            seq(
              optional($["_UsageDeclaration"]!),
              optional($["_ValuePart"]!),
              optional(seq("of", $["PayloadFeatureMember"]!)),
              optional(seq("from", $["FlowEndMember"]!, "to", $["FlowEndMember"]!)),
            ),
          ),
          $["_DefinitionBody"]!,
        ),
        symbol: usageAttrs("flow"),
        queries: usageQueries,
        model: usageModel,
        lints: flowLints,
        graphics: () => sysmlEdgeGraphics({ label: "«flow»", stroke: "#01579b", connector: "jumpover" }),
      }),

    SuccessionFlowUsage: ($) =>
      def({
        syntax: seq(
          $["_OptUsageModifiers"]!,
          "succession",
          "flow",
          choice(
            seq($["FlowEndMember"]!, "to", $["FlowEndMember"]!),
            seq(
              optional($["_UsageDeclaration"]!),
              optional($["_ValuePart"]!),
              optional(seq("of", $["PayloadFeatureMember"]!)),
              optional(seq("from", $["FlowEndMember"]!, "to", $["FlowEndMember"]!)),
            ),
          ),
          $["_DefinitionBody"]!,
        ),
        symbol: usageAttrs("flow"),
        queries: usageQueries,
        lints: flowLints,
        graphics: () =>
          sysmlEdgeGraphics({
            label: "«succession flow»",
            stroke: "#01579b",
            strokeDasharray: "4 2",
            connector: "jumpover",
          }),
      }),

    PayloadFeatureMember: ($) => field("ownedRelatedElement", $["PayloadFeature"]!),

    PayloadFeature: ($) =>
      choice(
        seq(optional($["_Identification"]!), $["_FeatureSpecializationPart"]!, optional($["_ValuePart"]!)),
        seq(optional($["_Identification"]!), $["_ValuePart"]!),
        seq($["OwnedFeatureTyping"]!, optional($["OwnedMultiplicity"]!)),
        seq($["OwnedMultiplicity"]!, $["OwnedFeatureTyping"]!),
      ),

    FlowEndMember: ($) => field("ownedRelatedElement", $["FlowEnd"]!),

    _OptRefSubDot: ($) => optional(seq($["OwnedReferenceSubsetting"]!, ".")),

    FlowEnd: ($) => seq($["_OptRefSubDot"]!, field("ownedRelationship", $["FlowFeatureMember"]!)),

    FlowFeatureMember: ($) => field("ownedRelatedElement", $["FlowFeature"]!),

    FlowFeature: ($) =>
      ref({
        syntax: field("ownedRelationship", $["QualifiedName"]!),
        name: (self: SysmlRuleSelf) => self["ownedRelationship"],
        targetKinds: ["Feature"],
        resolve: "qualified",
      }),

    // =====================================================================
    // ACTIONS
    // =====================================================================

    ActionDefinition: ($) =>
      def({
        syntax: seq(
          $["_OptUsageModifiers"]!,
          "action",
          "def",
          optional($["_Identification"]!),
          optional($["_SubclassificationPart"]!),
          optional($["_ParameterList"]!),
          $["_ActionBody"]!,
        ),
        symbol: defAttrs("action"),
        queries: definitionStructuralQueries,
        model: definitionModel,
        lints: actionDefinitionLints,
        graphics: () => sysmlNodeGraphics({ stereotype: "action def", fill: "#f0f9ff", stroke: "#0284c7" }),
      }),

    _ActionBody: ($) => choice(";", seq("{", repeat($["_ActionBodyItem"]!), "}")),

    _ActionBodyItem: ($) =>
      choice(
        $["Import"]!,
        $["AliasMember"]!,
        $["DefinitionMember"]!,
        $["VariantUsageMember"]!,
        $["NonOccurrenceUsageMember"]!,
        $["OccurrenceUsageMember"]!,
        seq($["_OptEmptySuccession"]!, $["OccurrenceUsageMember"]!),
        seq($["_OptEmptySuccession"]!, $["ActionNodeMember"]!),
        $["TargetSuccessionMember"]!,
        $["ReturnParameterMember"]!,
        $["AnnotatingMember"]!,
      ),

    TargetSuccessionMember: ($) =>
      seq(
        $["_OptVisibility"]!,
        choice(
          seq("first", $["ConnectorEndMember"]!, ";"),
          seq("then", $["ConnectorEndMember"]!, ";"),
          seq("if", field("guard", $["OwnedExpression"]!), "then", $["ConnectorEndMember"]!, ";"),
          seq("else", $["ConnectorEndMember"]!, ";"),
        ),
      ),

    EmptySuccessionMember: ($) => seq("then", optional(field("ownedRelatedElement", $["MultiplicitySourceEnd"]!))),

    MultiplicitySourceEnd: ($) => field("ownedRelationship", $["OwnedMultiplicity"]!),

    ActionNodeMember: ($) => seq($["_OptVisibility"]!, field("ownedRelatedElement", $["_ActionNode"]!)),

    _OptActionPrefix: ($) => optional(seq("action", optional($["_UsageDeclaration"]!))),

    _ActionNode: ($) =>
      choice(
        $["IfNode"]!,
        $["WhileLoopNode"]!,
        $["ForLoopNode"]!,
        $["ControlNode"]!,
        $["AcceptActionNode"]!,
        $["SendActionNode"]!,
        $["AssignActionNode"]!,
        $["TerminateActionNode"]!,
      ),

    IfNode: ($) =>
      seq(
        $["_OptUsageModifiers"]!,
        $["_OptActionPrefix"]!,
        "if",
        field("condition", $["OwnedExpression"]!),
        field("thenBody", $["ActionBodyParameter"]!),
        optional(seq("else", choice(field("elseBody", $["ActionBodyParameter"]!), $["IfNode"]!))),
      ),

    ActionBodyParameter: ($) => seq($["_OptActionPrefix"]!, "{", repeat($["_ActionBodyItem"]!), "}"),

    WhileLoopNode: ($) =>
      seq(
        $["_OptUsageModifiers"]!,
        $["_OptActionPrefix"]!,
        choice(seq("while", field("condition", $["OwnedExpression"]!)), "loop"),
        $["ActionBodyParameter"]!,
        optional(seq("until", field("untilCondition", $["OwnedExpression"]!), ";")),
      ),

    ForLoopNode: ($) =>
      seq(
        $["_OptUsageModifiers"]!,
        $["_OptActionPrefix"]!,
        "for",
        field("variable", $["ForVariableDeclaration"]!),
        "in",
        field("range", $["OwnedExpression"]!),
        $["ActionBodyParameter"]!,
      ),

    ForVariableDeclaration: ($) => $["_UsageDeclaration"]!,

    ControlNode: ($) => choice($["MergeNode"]!, $["DecisionNode"]!, $["JoinNode"]!, $["ForkNode"]!),

    MergeNode: ($) =>
      def({
        syntax: seq($["_OptUsageModifiers"]!, "merge", optional($["_UsageDeclaration"]!), $["_ActionBody"]!),
        symbol: usageAttrs("merge"),
        graphics: () => ({
          role: "node",
          node: {
            shape: "polygon",
            markup: [
              { tagName: "polygon", selector: "body" },
              { tagName: "text", selector: "label" },
            ],
            attrs: {
              body: { points: "20,0 40,20 20,40 0,20", fill: "#f0f9ff", stroke: "#0284c7", strokeWidth: 1.5 },
              label: {
                text: "{{name}}",
                fill: "#0f172a",
                fontSize: 10,
                fontWeight: "600",
                refX: 20,
                refY: 48,
                textAnchor: "middle",
              },
            },
            size: { width: 40, height: 40 },
          },
        }),
      }),

    DecisionNode: ($) =>
      def({
        syntax: seq($["_OptUsageModifiers"]!, "decide", optional($["_UsageDeclaration"]!), $["_ActionBody"]!),
        symbol: usageAttrs("decide"),
        graphics: () => ({
          role: "node",
          node: {
            shape: "polygon",
            markup: [
              { tagName: "polygon", selector: "body" },
              { tagName: "text", selector: "label" },
            ],
            attrs: {
              body: { points: "20,0 40,20 20,40 0,20", fill: "#f0f9ff", stroke: "#0284c7", strokeWidth: 1.5 },
              label: {
                text: "{{name}}",
                fill: "#0f172a",
                fontSize: 10,
                fontWeight: "600",
                refX: 20,
                refY: 48,
                textAnchor: "middle",
              },
            },
            size: { width: 40, height: 40 },
          },
        }),
      }),

    JoinNode: ($) =>
      def({
        syntax: seq($["_OptUsageModifiers"]!, "join", optional($["_UsageDeclaration"]!), $["_ActionBody"]!),
        symbol: usageAttrs("join"),
        graphics: () => ({
          role: "node",
          node: {
            shape: "rect",
            markup: [
              { tagName: "rect", selector: "body" },
              { tagName: "text", selector: "label" },
            ],
            attrs: {
              body: { fill: "#1e293b", stroke: "#0f172a", strokeWidth: 1, rx: 1, ry: 1 },
              label: { text: "{{name}}", fill: "#475569", fontSize: 9, refX: 0.5, refY: -8, textAnchor: "middle" },
            },
            size: { width: 60, height: 6 },
          },
        }),
      }),

    ForkNode: ($) =>
      def({
        syntax: seq($["_OptUsageModifiers"]!, "fork", optional($["_UsageDeclaration"]!), $["_ActionBody"]!),
        symbol: usageAttrs("fork"),
        graphics: () => ({
          role: "node",
          node: {
            shape: "rect",
            markup: [
              { tagName: "rect", selector: "body" },
              { tagName: "text", selector: "label" },
            ],
            attrs: {
              body: { fill: "#1e293b", stroke: "#0f172a", strokeWidth: 1, rx: 1, ry: 1 },
              label: { text: "{{name}}", fill: "#475569", fontSize: 9, refX: 0.5, refY: -8, textAnchor: "middle" },
            },
            size: { width: 60, height: 6 },
          },
        }),
      }),

    ActionUsage: ($) =>
      def({
        syntax: seq(
          $["_OptUsageModifiers"]!,
          "action",
          optional($["_UsageDeclaration"]!),
          optional(
            choice(
              seq($["_ValuePart"]!, optional($["_ParameterList"]!)),
              seq($["_ParameterList"]!, optional($["_FeatureSpecializationPart"]!), optional($["_ValuePart"]!)),
            ),
          ),
          $["_ActionBody"]!,
        ),
        symbol: usageAttrs("action"),
        queries: usageQueries,
        model: usageModel,
        lints: actionUsageLints,
        graphics: () => sysmlUsageGraphics({ stereotype: "action", fill: "#f0f9ff", stroke: "#0284c7" }),
      }),

    // -----------------------------------------------------------------
    // ACCEPT / SEND / ASSIGN action nodes
    // -----------------------------------------------------------------

    _AcceptParameterPart: ($) =>
      choice(
        seq(optional($["Name"]!), "at", field("timeInstant", $["OwnedExpression"]!)),
        seq(optional($["Name"]!), "after", field("timeDelay", $["OwnedExpression"]!)),
        seq(optional($["Name"]!), "when", field("changeCondition", $["OwnedExpression"]!)),
        seq($["PayloadFeatureMember"]!, optional(seq("via", $["OwnedReferenceSubsetting"]!))),
      ),

    AcceptActionNode: ($) =>
      def({
        syntax: seq(
          $["_OptUsageModifiers"]!,
          $["_OptActionPrefix"]!,
          "accept",
          $["_AcceptParameterPart"]!,
          $["_ActionBody"]!,
        ),
        symbol: usageAttrs("action"),
        queries: usageQueries,
        model: usageModel,
        lints: usageLints,
        graphics: () => ({
          role: "node",
          node: {
            shape: "polygon",
            markup: [
              { tagName: "polygon", selector: "body" },
              { tagName: "text", selector: "stereotype" },
              { tagName: "text", selector: "label" },
            ],
            attrs: {
              body: { points: "0,0 120,0 120,40 0,40 16,20", fill: "#f0f9ff", stroke: "#0284c7", strokeWidth: 1.5 },
              stereotype: {
                text: "«accept»",
                fill: "#0284c7",
                fontSize: 9,
                fontStyle: "italic",
                refX: 0.55,
                refY: 14,
                textAnchor: "middle",
              },
              label: {
                text: "{{name}}",
                fill: "#0f172a",
                fontSize: 11,
                fontWeight: "bold",
                refX: 0.55,
                refY: 28,
                textAnchor: "middle",
              },
            },
            size: { width: 120, height: 40 },
          },
        }),
      }),

    SendActionNode: ($) =>
      def({
        syntax: seq(
          $["_OptUsageModifiers"]!,
          $["_OptActionPrefix"]!,
          "send",
          optional(
            choice(
              seq(
                field("sentItem", $["OwnedExpression"]!),
                optional(seq("via", $["OwnedReferenceSubsetting"]!)),
                optional(seq("to", field("receiver", $["OwnedExpression"]!))),
              ),
              seq("via", $["OwnedReferenceSubsetting"]!, optional(seq("to", field("receiver", $["OwnedExpression"]!)))),
              seq("to", field("receiver", $["OwnedExpression"]!)),
            ),
          ),
          $["_ActionBody"]!,
        ),
        symbol: usageAttrs("action"),
        queries: usageQueries,
        model: usageModel,
        lints: usageLints,
        graphics: () => ({
          role: "node",
          node: {
            shape: "polygon",
            markup: [
              { tagName: "polygon", selector: "body" },
              { tagName: "text", selector: "stereotype" },
              { tagName: "text", selector: "label" },
            ],
            attrs: {
              body: { points: "0,0 104,0 120,20 104,40 0,40", fill: "#f0f9ff", stroke: "#0284c7", strokeWidth: 1.5 },
              stereotype: {
                text: "«send»",
                fill: "#0284c7",
                fontSize: 9,
                fontStyle: "italic",
                refX: 0.45,
                refY: 14,
                textAnchor: "middle",
              },
              label: {
                text: "{{name}}",
                fill: "#0f172a",
                fontSize: 11,
                fontWeight: "bold",
                refX: 0.45,
                refY: 28,
                textAnchor: "middle",
              },
            },
            size: { width: 120, height: 40 },
          },
        }),
      }),

    AssignActionNode: ($) =>
      def({
        syntax: seq(
          $["_OptUsageModifiers"]!,
          $["_OptActionPrefix"]!,
          "assign",
          choice(
            seq(field("targetFeature", $["OwnedExpression"]!), ":=", field("assignedValue", $["OwnedExpression"]!)),
            seq(field("assignedValue", $["OwnedExpression"]!), "=:", field("targetFeature", $["OwnedExpression"]!)),
          ),
          $["_ActionBody"]!,
        ),
        symbol: usageAttrs("action"),
        queries: usageQueries,
        model: usageModel,
        lints: usageLints,
      }),

    TerminateActionNode: ($) =>
      def({
        syntax: seq(
          $["_OptUsageModifiers"]!,
          $["_OptActionPrefix"]!,
          "terminate",
          optional(field("terminatedOccurrence", $["OwnedExpression"]!)),
          $["_ActionBody"]!,
        ),
        symbol: usageAttrs("action"),
        queries: usageQueries,
        model: usageModel,
        lints: usageLints,
      }),

    PerformActionUsage: ($) =>
      def({
        syntax: seq(
          $["_OptUsageModifiers"]!,
          "perform",
          choice(
            seq($["OwnedReferenceSubsetting"]!, optional($["_FeatureSpecializationPart"]!)),
            seq("action", optional($["_UsageDeclaration"]!)),
          ),
          optional(
            choice(
              seq($["_ValuePart"]!, optional($["_ParameterList"]!)),
              seq($["_ParameterList"]!, optional($["_FeatureSpecializationPart"]!), optional($["_ValuePart"]!)),
            ),
          ),
          $["_ActionBody"]!,
        ),
        symbol: usageAttrs("action"),
        queries: usageQueries,
        model: usageModel,
        lints: actionUsageLints,
        graphics: () => sysmlUsageGraphics({ stereotype: "perform", fill: "#f0f9ff", stroke: "#0369a1" }),
      }),

    // =====================================================================
    // CALCULATIONS
    // =====================================================================

    CalculationDefinition: ($) =>
      def({
        syntax: seq(
          $["_OptUsageModifiers"]!,
          "calc",
          "def",
          optional($["_Identification"]!),
          optional($["_SubclassificationPart"]!),
          optional($["_ParameterList"]!),
          $["_CalculationBody"]!,
        ),
        symbol: defAttrs("calc"),
        queries: calculationQueries,
        model: calculationDefinitionModel,
        lints: calculationDefinitionLints,
        graphics: () => sysmlNodeGraphics({ stereotype: "calc def", fill: "#f0fdfa", stroke: "#0f766e" }),
      }),

    _CalculationBody: ($) =>
      choice(
        ";",
        seq(
          "{",
          repeat(choice($["_ActionBodyItem"]!, $["ReturnParameterMember"]!)),
          optional($["ResultExpressionMember"]!),
          "}",
        ),
      ),

    _ParameterList: ($) => seq("(", optional(seq($["ParameterMember"]!, repeat(seq(",", $["ParameterMember"]!)))), ")"),

    ParameterMember: ($) => seq($["_OptVisibility"]!, field("ownedRelatedElement", $["_UsageElement"]!)),

    ReturnParameterMember: ($) =>
      seq($["_OptVisibility"]!, "return", field("ownedRelatedElement", $["_UsageElement"]!)),

    ResultExpressionMember: ($) => seq($["_OptVisibility"]!, field("ownedRelatedElement", $["OwnedExpression"]!)),

    CalculationUsage: ($) =>
      def({
        syntax: seq(
          $["_OptUsageModifiers"]!,
          "calc",
          optional($["_UsageDeclaration"]!),
          optional($["_ValuePart"]!),
          optional($["_ParameterList"]!),
          $["_CalculationBody"]!,
        ),
        symbol: usageAttrs("calc"),
        queries: calculationUsageQueries,
        model: calculationUsageModel,
        lints: calculationUsageLints,
        graphics: () => sysmlUsageGraphics({ stereotype: "calc", fill: "#f0fdfa", stroke: "#0f766e" }),
      }),

    // =====================================================================
    // CONSTRAINTS
    // =====================================================================

    ConstraintDefinition: ($) =>
      def({
        syntax: seq(
          $["_OptUsageModifiers"]!,
          "constraint",
          "def",
          optional($["_Identification"]!),
          optional($["_SubclassificationPart"]!),
          $["_CalculationBody"]!,
        ),
        symbol: defAttrs("constraint"),
        queries: constraintDefinitionQueries,
        model: constraintDefinitionModel,
        lints: constraintDefinitionLints,
        graphics: () => sysmlNodeGraphics({ stereotype: "constraint def", fill: "#fff1f2", stroke: "#e11d48" }),
      }),

    ConstraintUsage: ($) =>
      def({
        syntax: seq(
          $["_OptUsageModifiers"]!,
          "constraint",
          optional($["_UsageDeclaration"]!),
          optional($["_ValuePart"]!),
          $["_CalculationBody"]!,
        ),
        symbol: usageAttrs("constraint"),
        queries: constraintUsageQueries,
        model: constraintUsageModel,
        lints: constraintUsageLintRules,
        graphics: () => sysmlUsageGraphics({ stereotype: "constraint", fill: "#fff1f2", stroke: "#f43f5e" }),
      }),

    AssertConstraintUsage: ($) =>
      def({
        syntax: seq(
          $["_OptUsageModifiers"]!,
          "assert",
          optional(field("isNegated", "not")),
          choice(
            seq($["OwnedReferenceSubsetting"]!, optional($["_FeatureSpecializationPart"]!)),
            seq("constraint", optional($["_UsageDeclaration"]!), optional($["_ValuePart"]!)),
          ),
          $["_CalculationBody"]!,
        ),
        symbol: usageAttrs("constraint"),
        queries: constraintUsageQueries,
        model: constraintUsageModel,
        lints: constraintUsageLintRules,
      }),

    // =====================================================================
    // REQUIREMENTS
    // =====================================================================

    RequirementDefinition: ($) =>
      def({
        syntax: seq(
          $["_OptUsageModifiers"]!,
          "requirement",
          "def",
          optional($["_Identification"]!),
          optional($["_SubclassificationPart"]!),
          $["_RequirementBody"]!,
        ),
        symbol: defAttrs("requirement"),
        queries: requirementQueries,
        model: requirementDefinitionModel,
        lints: {
          ...requirementDefinitionLintsEnhanced,
          evolutionCheck: (_db: QueryDB, self: SymbolEntry, previous?: SymbolEntry) => {
            if (previous) {
              const prevIsAbstract = (previous.metadata as Record<string, unknown>)?.["isAbstract"];
              const currIsAbstract = (self.metadata as Record<string, unknown>)?.["isAbstract"];
              if (currIsAbstract && !prevIsAbstract) {
                return error(SysML2ErrorCode.ABSTRACT_REQUIREMENT_VIOLATION.message(), {
                  code: SysML2ErrorCode.ABSTRACT_REQUIREMENT_VIOLATION.code,
                  field: "declaredName",
                });
              }
            }
            return null;
          },
        },
        graphics: () =>
          sysmlNodeGraphics({
            stereotype: "requirement def",
            fill: "#f5f3ff",
            stroke: "#7c3aed",
            width: 200,
            height: 70,
          }),
        diff: {
          ignore: ["description", "text"], // Formatting of text is ignored, logical rules matter
          breaking: ["subject", "isAbstract"],
        },
      }),

    _RequirementBody: ($) => choice(";", seq("{", repeat($["_RequirementBodyItem"]!), "}")),

    _RequirementBodyItem: ($) =>
      choice(
        $["_DefinitionBodyItem"]!,
        $["SubjectMember"]!,
        $["RequirementConstraintMember"]!,
        $["FramedConcernMember"]!,
        $["VerifyRequirementUsageMember"]!,
        $["ActorMember"]!,
        $["StakeholderMember"]!,
      ),

    FramedConcernMember: ($) =>
      seq(
        $["_OptVisibility"]!,
        "frame",
        choice(
          seq($["OwnedReferenceSubsetting"]!, optional($["_FeatureSpecializationPart"]!)),
          seq("concern", optional($["_UsageDeclaration"]!)),
        ),
        optional($["_ValuePart"]!),
        $["_RequirementBody"]!,
      ),

    SubjectMember: ($) => seq($["_OptVisibility"]!, field("ownedRelatedElement", $["SubjectUsage"]!)),

    SubjectUsage: ($) =>
      def({
        syntax: seq("subject", $["_OptUsageModifiers"]!, $["_Usage"]!),
        symbol: usageAttrs("subject"),
        model: usageModel,
        lints: usageLints,
        graphics: () => sysmlUsageGraphics({ stereotype: "subject", fill: "#f1f8e9", stroke: "#33691e" }),
      }),

    RequirementConstraintMember: ($) =>
      seq(
        $["_OptVisibility"]!,
        field("constraintKind", choice("assume", "require")),
        field("ownedRelatedElement", $["RequirementConstraintUsage"]!),
      ),

    RequirementConstraintUsage: ($) =>
      def({
        syntax: choice(
          seq($["OwnedReferenceSubsetting"]!, repeat($["_FeatureSpecialization"]!), $["_CalculationBody"]!),
          seq(
            $["_OptUsageModifiers"]!,
            optional("constraint"),
            optional($["_UsageDeclaration"]!),
            optional($["_ValuePart"]!),
            $["_CalculationBody"]!,
          ),
        ),
        symbol: usageAttrs("constraint"),
        queries: constraintUsageQueries,
        model: constraintUsageModel,
      }),

    ActorMember: ($) => seq($["_OptVisibility"]!, field("ownedRelatedElement", $["ActorUsage"]!)),

    ActorUsage: ($) =>
      def({
        syntax: seq("actor", $["_OptUsageModifiers"]!, $["_Usage"]!),
        symbol: usageAttrs("actor"),
        model: usageModel,
        graphics: () => ({
          role: "node",
          node: {
            shape: "rect",
            markup: [
              { tagName: "circle", selector: "actorHead" },
              { tagName: "line", selector: "actorSpine" },
              { tagName: "line", selector: "actorArms" },
              { tagName: "line", selector: "actorLeftLeg" },
              { tagName: "line", selector: "actorRightLeg" },
              { tagName: "text", selector: "stereotype" },
              { tagName: "text", selector: "label" },
            ],
            attrs: {
              actorHead: { cx: 25, cy: 12, r: 8, fill: "#fff7ed", stroke: "#ea580c", strokeWidth: 1.5 },
              actorSpine: { x1: 25, y1: 20, x2: 25, y2: 38, stroke: "#ea580c", strokeWidth: 1.5 },
              actorArms: { x1: 10, y1: 26, x2: 40, y2: 26, stroke: "#ea580c", strokeWidth: 1.5 },
              actorLeftLeg: { x1: 25, y1: 38, x2: 12, y2: 54, stroke: "#ea580c", strokeWidth: 1.5 },
              actorRightLeg: { x1: 25, y1: 38, x2: 38, y2: 54, stroke: "#ea580c", strokeWidth: 1.5 },
              stereotype: {
                text: "«actor»",
                fill: "#ea580c",
                fontSize: 9,
                fontStyle: "italic",
                textAnchor: "middle",
                refX: 25,
                refY: 66,
              },
              label: {
                text: "{{name}}",
                fill: "#0f172a",
                fontSize: 11,
                fontWeight: "bold",
                textAnchor: "middle",
                refX: 25,
                refY: 78,
              },
            },
            size: { width: 50, height: 85 },
          },
        }),
      }),

    StakeholderMember: ($) => seq($["_OptVisibility"]!, field("ownedRelatedElement", $["StakeholderUsage"]!)),

    StakeholderUsage: ($) =>
      def({
        syntax: seq("stakeholder", $["_OptUsageModifiers"]!, $["_Usage"]!),
        symbol: usageAttrs("stakeholder"),
        model: usageModel,
        graphics: () => sysmlUsageGraphics({ stereotype: "stakeholder", fill: "#fbe9e7", stroke: "#bf360c" }),
      }),

    RequirementUsage: ($) =>
      def({
        syntax: seq(
          $["_OptUsageModifiers"]!,
          "requirement",
          optional($["_UsageDeclaration"]!),
          optional($["_ValuePart"]!),
          $["_RequirementBody"]!,
        ),
        symbol: usageAttrs("requirement"),
        queries: requirementUsageQueries,
        model: requirementUsageModel,
        lints: requirementUsageLintsEnhanced,
        graphics: () => sysmlUsageGraphics({ stereotype: "requirement", fill: "#f5f3ff", stroke: "#8b5cf6" }),
      }),

    SatisfyRequirementUsage: ($) =>
      def({
        syntax: seq(
          $["_OptUsageModifiers"]!,
          optional("assert"),
          optional(field("isNegated", "not")),
          "satisfy",
          choice(
            seq($["OwnedReferenceSubsetting"]!, optional($["_FeatureSpecializationPart"]!)),
            seq("requirement", optional($["_UsageDeclaration"]!)),
          ),
          optional($["_ValuePart"]!),
          optional(seq("by", field("satisfyingFeature", $["OwnedReferenceSubsetting"]!))),
          $["_RequirementBody"]!,
        ),
        symbol: usageAttrs("requirement"),
        queries: satisfyRequirementQueries,
        model: satisfyRequirementModel,
        lints: satisfyRequirementLints,
        graphics: () => sysmlEdgeGraphics({ label: "«satisfy»", stroke: "#7c3aed", strokeDasharray: "8 4" }),
      }),

    // =====================================================================
    // CONCERNS
    // =====================================================================

    ConcernDefinition: ($) =>
      def({
        syntax: seq(
          $["_OptUsageModifiers"]!,
          "concern",
          "def",
          optional($["_Identification"]!),
          optional($["_SubclassificationPart"]!),
          $["_RequirementBody"]!,
        ),
        symbol: defAttrs("concern"),
        queries: definitionStructuralQueries,
        model: definitionModel,
        lints: definitionLints,
        graphics: () => sysmlNodeGraphics({ stereotype: "concern def", fill: "#fdf2f8", stroke: "#db2777" }),
      }),

    ConcernUsage: ($) =>
      def({
        syntax: seq(
          $["_OptUsageModifiers"]!,
          "concern",
          optional($["_UsageDeclaration"]!),
          optional($["_ValuePart"]!),
          $["_RequirementBody"]!,
        ),
        symbol: usageAttrs("concern"),
        queries: usageQueries,
        model: usageModel,
        lints: usageLints,
        graphics: () => sysmlUsageGraphics({ stereotype: "concern", fill: "#fdf2f8", stroke: "#ec4899" }),
      }),

    // =====================================================================
    // CASES
    // =====================================================================

    CaseDefinition: ($) =>
      def({
        syntax: seq(
          $["_OptUsageModifiers"]!,
          "case",
          "def",
          optional($["_Identification"]!),
          optional($["_SubclassificationPart"]!),
          $["_CaseBody"]!,
        ),
        symbol: defAttrs("case"),
        queries: definitionStructuralQueries,
        model: definitionModel,
        lints: definitionLints,
        graphics: () => sysmlNodeGraphics({ stereotype: "case def", fill: "#ede7f6", stroke: "#4527a0" }),
      }),

    _CaseBody: ($) =>
      choice(
        ";",
        seq(
          "{",
          repeat(
            choice(
              $["_ActionBodyItem"]!,
              $["SubjectMember"]!,
              $["ActorMember"]!,
              $["StakeholderMember"]!,
              $["ObjectiveMember"]!,
            ),
          ),
          optional($["ResultExpressionMember"]!),
          "}",
        ),
      ),

    CaseUsage: ($) =>
      def({
        syntax: seq(
          $["_OptUsageModifiers"]!,
          "case",
          optional($["_UsageDeclaration"]!),
          optional($["_ValuePart"]!),
          $["_CaseBody"]!,
        ),
        symbol: usageAttrs("case"),
        queries: usageQueries,
        model: usageModel,
        lints: usageLints,
        graphics: () => sysmlUsageGraphics({ stereotype: "case", fill: "#ede7f6", stroke: "#311b92" }),
      }),

    AnalysisCaseDefinition: ($) =>
      def({
        syntax: seq(
          $["_OptUsageModifiers"]!,
          "analysis",
          "def",
          optional($["_Identification"]!),
          optional($["_SubclassificationPart"]!),
          $["_CaseBody"]!,
        ),
        symbol: defAttrs("analysisCase"),
        queries: definitionStructuralQueries,
        model: definitionModel,
        lints: definitionLints,
        graphics: () => sysmlNodeGraphics({ stereotype: "analysis case def", fill: "#ede7f6", stroke: "#311b92" }),
      }),

    AnalysisCaseUsage: ($) =>
      def({
        syntax: seq(
          $["_OptUsageModifiers"]!,
          "analysis",
          optional($["_UsageDeclaration"]!),
          optional($["_ValuePart"]!),
          $["_CaseBody"]!,
        ),
        symbol: usageAttrs("analysisCase"),
        queries: usageQueries,
        model: usageModel,
        lints: usageLints,
        graphics: () => sysmlUsageGraphics({ stereotype: "analysis case", fill: "#ede7f6", stroke: "#512da8" }),
      }),

    VerificationCaseDefinition: ($) =>
      def({
        syntax: seq(
          $["_OptUsageModifiers"]!,
          "verification",
          "def",
          optional($["_Identification"]!),
          optional($["_SubclassificationPart"]!),
          $["_VerificationBody"]!,
        ),
        symbol: defAttrs("verificationCase"),
        queries: verificationCaseQueries,
        model: verificationCaseDefinitionModel,
        lints: verificationCaseDefinitionLints,
        graphics: () => sysmlNodeGraphics({ stereotype: "verification def", fill: "#e8eaf6", stroke: "#3f51b5" }),
      }),

    VerificationCaseUsage: ($) =>
      def({
        syntax: seq(
          $["_OptUsageModifiers"]!,
          "verification",
          optional($["_UsageDeclaration"]!),
          optional($["_ValuePart"]!),
          $["_VerificationBody"]!,
        ),
        symbol: usageAttrs("verificationCase"),
        queries: verificationCaseUsageQueries,
        model: verificationCaseUsageModel,
        graphics: () => sysmlUsageGraphics({ stereotype: "verification case", fill: "#e8eaf6", stroke: "#1a237e" }),
        lints: verificationCaseUsageLints,
      }),

    _VerificationBody: ($) =>
      choice(";", seq("{", repeat($["_VerificationBodyItem"]!), optional($["ResultExpressionMember"]!), "}")),

    _VerificationBodyItem: ($) =>
      choice(
        $["_ActionBodyItem"]!,
        $["VerifyRequirementUsageMember"]!,
        $["ObjectiveMember"]!,
        $["SubjectMember"]!,
        $["ActorMember"]!,
        $["StakeholderMember"]!,
        $["AnnotatingMember"]!,
      ),

    VerifyRequirementUsageMember: ($) =>
      seq($["_OptVisibility"]!, field("ownedRelatedElement", $["VerifyRequirementUsage"]!)),

    VerifyRequirementUsage: ($) =>
      def({
        syntax: seq(
          $["_OptUsageModifiers"]!,
          "verify",
          choice(
            seq($["OwnedReferenceSubsetting"]!, optional($["_FeatureSpecializationPart"]!)),
            seq("requirement", optional($["_UsageDeclaration"]!)),
          ),
          optional($["_ValuePart"]!),
          $["_RequirementBody"]!,
        ),
        symbol: usageAttrs("verification"),
        queries: usageQueries,
        model: usageModel,
        lints: verifyRequirementLints,
        graphics: () => sysmlEdgeGraphics({ label: "«verify»", stroke: "#3f51b5", strokeDasharray: "4 4" }),
      }),

    ObjectiveMember: ($) => seq($["_OptVisibility"]!, field("ownedRelatedElement", $["ObjectiveRequirementUsage"]!)),

    ObjectiveRequirementUsage: ($) =>
      def({
        syntax: seq(
          "objective",
          $["_OptUsageModifiers"]!,
          optional($["_UsageDeclaration"]!),
          optional($["_ValuePart"]!),
          $["_RequirementBody"]!,
        ),
        symbol: usageAttrs("objective"),
        model: usageModel,
      }),

    UseCaseDefinition: ($) =>
      def({
        syntax: seq(
          $["_OptUsageModifiers"]!,
          "use",
          "case",
          "def",
          optional($["_Identification"]!),
          optional($["_SubclassificationPart"]!),
          $["_CaseBody"]!,
        ),
        symbol: defAttrs("useCase"),
        queries: definitionStructuralQueries,
        model: definitionModel,
        lints: definitionLints,
        graphics: () => ({
          role: "node",
          node: {
            shape: "ellipse",
            markup: [
              { tagName: "ellipse", selector: "body" },
              { tagName: "text", selector: "stereotype" },
              { tagName: "text", selector: "label" },
            ],
            attrs: {
              body: {
                refCx: "50%",
                refCy: "50%",
                refRx: "50%",
                refRy: "50%",
                fill: "#fdf2f8",
                stroke: "#db2777",
                strokeWidth: 1.5,
              },
              stereotype: {
                text: "«use case def»",
                fill: "#db2777",
                fontSize: 10,
                fontStyle: "italic",
                textAnchor: "middle",
                refX: 0.5,
                refY: 18,
              },
              label: {
                text: "{{name}}",
                fill: "#0f172a",
                fontSize: 12,
                fontWeight: "bold",
                textAnchor: "middle",
                refX: 0.5,
                refY: 34,
              },
            },
            size: { width: 160, height: 60 },
          },
        }),
      }),

    UseCaseUsage: ($) =>
      def({
        syntax: seq(
          $["_OptUsageModifiers"]!,
          "use",
          "case",
          optional($["_UsageDeclaration"]!),
          optional($["_ValuePart"]!),
          $["_CaseBody"]!,
        ),
        symbol: usageAttrs("useCase"),
        queries: usageQueries,
        model: usageModel,
        lints: usageLints,
        graphics: () => ({
          role: "node",
          node: {
            shape: "ellipse",
            markup: [
              { tagName: "ellipse", selector: "body" },
              { tagName: "text", selector: "stereotype" },
              { tagName: "text", selector: "label" },
            ],
            attrs: {
              body: {
                refCx: "50%",
                refCy: "50%",
                refRx: "50%",
                refRy: "50%",
                fill: "#fdf2f8",
                stroke: "#db2777",
                strokeWidth: 1.5,
                strokeDasharray: "6 3",
              },
              stereotype: {
                text: "«use case»",
                fill: "#db2777",
                fontSize: 9,
                fontStyle: "italic",
                textAnchor: "middle",
                refX: 0.5,
                refY: 16,
              },
              label: {
                text: "{{name}}",
                fill: "#0f172a",
                fontSize: 12,
                fontWeight: "bold",
                textAnchor: "middle",
                refX: 0.5,
                refY: 32,
              },
            },
            size: { width: 140, height: 50 },
          },
        }),
      }),

    IncludeUseCaseUsage: ($) =>
      def({
        syntax: seq(
          $["_OptUsageModifiers"]!,
          "include",
          choice(
            seq($["OwnedReferenceSubsetting"]!, optional($["_FeatureSpecializationPart"]!)),
            seq("use", "case", optional($["_UsageDeclaration"]!)),
          ),
          optional($["_ValuePart"]!),
          $["_CaseBody"]!,
        ),
        symbol: usageAttrs("useCase"),
        queries: usageQueries,
        model: usageModel,
        graphics: () => ({
          role: "node",
          node: {
            shape: "ellipse",
            markup: [
              { tagName: "ellipse", selector: "body" },
              { tagName: "text", selector: "stereotype" },
              { tagName: "text", selector: "label" },
            ],
            attrs: {
              body: {
                refCx: "50%",
                refCy: "50%",
                refRx: "50%",
                refRy: "50%",
                fill: "#fdf2f8",
                stroke: "#db2777",
                strokeWidth: 1.5,
                strokeDasharray: "6 3",
              },
              stereotype: {
                text: "«include»",
                fill: "#db2777",
                fontSize: 9,
                fontStyle: "italic",
                textAnchor: "middle",
                refX: 0.5,
                refY: 16,
              },
              label: {
                text: "{{name}}",
                fill: "#0f172a",
                fontSize: 12,
                fontWeight: "bold",
                textAnchor: "middle",
                refX: 0.5,
                refY: 32,
              },
            },
            size: { width: 140, height: 50 },
          },
        }),
      }),

    // =====================================================================
    // STATES
    // =====================================================================

    StateDefinition: ($) =>
      def({
        syntax: seq(
          $["_OptUsageModifiers"]!,
          "state",
          "def",
          optional($["_Identification"]!),
          optional($["_SubclassificationPart"]!),
          choice(";", seq(optional(field("isParallel", "parallel")), "{", repeat($["_StateBodyItem"]!), "}")),
        ),
        symbol: (self: SysmlRuleSelf) => ({
          kind: "Definition" as const,
          name: self.declaredName,
          exports: [],
          attributes: {
            isAbstract: self.isAbstract,
            isVariation: self.isVariation,
            isParallel: self.isParallel,
          },
        }),
        queries: stateQueries,
        model: stateDefinitionModel,
        lints: stateDefinitionLints,
        graphics: () => sysmlNodeGraphics({ stereotype: "state def", fill: "#fffbeb", stroke: "#d97706" }),
      }),

    _StateBodyItem: ($) =>
      choice(
        $["Import"]!,
        $["AliasMember"]!,
        $["DefinitionMember"]!,
        $["VariantUsageMember"]!,
        $["NonOccurrenceUsageMember"]!,
        $["OccurrenceUsageMember"]!,
        seq($["_OptEmptySuccession"]!, $["OccurrenceUsageMember"]!),
        $["TransitionUsageMember"]!,
        $["TargetTransitionUsageMember"]!,
        $["TargetSuccessionMember"]!,
        $["EntryActionMember"]!,
        $["DoActionMember"]!,
        $["ExitActionMember"]!,
        $["AnnotatingMember"]!,
      ),

    EntryActionMember: ($) =>
      seq(
        $["_OptVisibility"]!,
        "entry",
        field("ownedRelatedElement", $["StateActionUsage"]!),
        optional(seq("then", field("entryTarget", $["ConnectorEndMember"]!), ";")),
      ),

    DoActionMember: ($) => seq($["_OptVisibility"]!, "do", field("ownedRelatedElement", $["StateActionUsage"]!)),

    ExitActionMember: ($) => seq($["_OptVisibility"]!, "exit", field("ownedRelatedElement", $["StateActionUsage"]!)),

    StateActionUsage: ($) =>
      choice(
        ";",
        $["SendActionNode"]!,
        $["AcceptActionNode"]!,
        $["AssignActionNode"]!,
        $["PerformActionUsage"]!,
        seq("action", optional($["_UsageDeclaration"]!), optional($["_ValuePart"]!), $["_ActionBody"]!),
        seq(optional($["_UsageDeclaration"]!), optional($["_ValuePart"]!), $["_ActionBody"]!),
      ),

    StateUsage: ($) =>
      def({
        syntax: seq(
          $["_OptUsageModifiers"]!,
          "state",
          optional($["_UsageDeclaration"]!),
          optional($["_ValuePart"]!),
          choice(";", seq(optional(field("isParallel", "parallel")), "{", repeat($["_StateBodyItem"]!), "}")),
        ),
        symbol: (self: SysmlRuleSelf) => ({
          kind: "Usage" as const,
          name: self.declaredName,
          attributes: {
            ...usageAttrs("state")(self).attributes,
            isParallel: self.isParallel,
          },
        }),
        queries: { ...usageQueries, ...stateQueries },
        model: stateUsageModel,
        lints: stateUsageLints,
        graphics: () => sysmlUsageGraphics({ stereotype: "state", fill: "#fffbeb", stroke: "#f59e0b" }),
      }),

    ExhibitStateUsage: ($) =>
      def({
        syntax: seq(
          $["_OptUsageModifiers"]!,
          "exhibit",
          choice(
            seq($["OwnedReferenceSubsetting"]!, optional($["_FeatureSpecializationPart"]!)),
            seq("state", optional($["_UsageDeclaration"]!)),
          ),
          optional($["_ValuePart"]!),
          choice(";", seq(optional(field("isParallel", "parallel")), "{", repeat($["_StateBodyItem"]!), "}")),
        ),
        symbol: (self: SysmlRuleSelf) => ({
          kind: "Usage" as const,
          name: self.declaredName,
          attributes: {
            ...usageAttrs("state")(self).attributes,
            isParallel: self.isParallel,
          },
          graphics: () => sysmlUsageGraphics({ stereotype: "exhibit", fill: "#fff8e1", stroke: "#ff8f00" }),
        }),
        queries: { ...usageQueries, ...stateQueries },
        model: stateUsageModel,
        lints: stateUsageLints,
      }),

    _TransitionEffectAction: ($) =>
      choice(
        seq(
          "send",
          field("sentItem", $["OwnedExpression"]!),
          optional(seq("via", $["OwnedReferenceSubsetting"]!)),
          optional(seq("to", field("receiver", $["OwnedExpression"]!))),
        ),
        seq("accept", $["_AcceptParameterPart"]!),
        seq(
          "assign",
          choice(
            seq(field("targetFeature", $["OwnedExpression"]!), ":=", field("assignedValue", $["OwnedExpression"]!)),
            seq(field("assignedValue", $["OwnedExpression"]!), "=:", field("targetFeature", $["OwnedExpression"]!)),
          ),
        ),
        seq("perform", $["OwnedReferenceSubsetting"]!),
        seq(
          "action",
          optional($["_UsageDeclaration"]!),
          optional($["_ValuePart"]!),
          optional(seq("{", repeat($["_ActionBodyItem"]!), "}")),
        ),
        seq($["OwnedReferenceSubsetting"]!, optional(seq("{", repeat($["_ActionBodyItem"]!), "}"))),
      ),

    TransitionUsageMember: ($) => seq($["_OptVisibility"]!, field("ownedRelatedElement", $["TransitionUsage"]!)),

    TargetTransitionUsageMember: ($) =>
      seq($["_OptVisibility"]!, field("ownedRelatedElement", $["TargetTransitionUsage"]!)),

    TargetTransitionUsage: ($) =>
      def({
        syntax: seq(
          optional("transition"),
          choice(
            seq(
              "accept",
              field("trigger", $["_AcceptParameterPart"]!),
              optional(seq("if", field("guard", $["OwnedExpression"]!))),
              optional(seq("do", field("effect", $["_TransitionEffectAction"]!))),
            ),
            seq(
              "if",
              field("guard", $["OwnedExpression"]!),
              optional(seq("do", field("effect", $["_TransitionEffectAction"]!))),
            ),
            seq("do", field("effect", $["_TransitionEffectAction"]!)),
          ),
          "then",
          $["ConnectorEndMember"]!,
          $["_ActionBody"]!,
        ),
        symbol: (self: SysmlRuleSelf) => ({
          ...usageAttrs("transition")(self),
          attributes: {
            ...usageAttrs("transition")(self).attributes,
            trigger: self.trigger,
            guard: self.guard,
            effect: self.effect,
          },
        }),
        queries: usageQueries,
        model: usageModel,
        lints: transitionUsageLints,
        graphics: () =>
          sysmlEdgeGraphics({
            label: "«transition»",
            stroke: "#f9a825",
            targetMarker: "classic",
            router: "manhattan",
            connector: "rounded",
          }),
      }),

    TransitionUsage: ($) =>
      def({
        syntax: seq(
          "transition",
          optional(seq(optional($["_UsageDeclaration"]!), "first")),
          choice(
            ref({
              syntax: field("source", $["QualifiedName"]!),
              name: (self: SysmlRuleSelf) => self["source"],
              targetKinds: ["Feature"],
              resolve: "qualified",
            }),
            field("source", $["OwnedFeatureChain"]!),
          ),
          optional(seq("accept", field("trigger", $["_AcceptParameterPart"]!))),
          optional(seq("if", field("guard", $["OwnedExpression"]!))),
          optional(seq("do", field("effect", $["_TransitionEffectAction"]!))),
          "then",
          $["ConnectorEndMember"]!,
          $["_ActionBody"]!,
        ),
        symbol: (self: SysmlRuleSelf) => ({
          ...usageAttrs("transition")(self),
          attributes: {
            ...usageAttrs("transition")(self).attributes,
            trigger: self.trigger,
            guard: self.guard,
            effect: self.effect,
          },
        }),
        queries: usageQueries,
        model: usageModel,
        lints: transitionUsageLints,
        graphics: () =>
          sysmlEdgeGraphics({
            label: "«transition»",
            stroke: "#f9a825",
            targetMarker: "classic",
            router: "manhattan",
            connector: "rounded",
          }),
      }),

    // =====================================================================
    // VIEWS
    // =====================================================================

    ExposeMember: ($) =>
      seq(
        $["_OptVisibility"]!,
        "expose",
        choice($["_ImportedNamespace"]!, $["_ImportedMembership"]!, field("ownedRelatedElement", $["FilterPackage"]!)),
        $["_RelationshipBody"]!,
      ),

    ViewRenderingMember: ($) =>
      seq(
        $["_OptVisibility"]!,
        "render",
        choice(
          seq("rendering", optional($["_UsageDeclaration"]!)),
          seq($["OwnedReferenceSubsetting"]!, optional($["_FeatureSpecializationPart"]!)),
        ),
        $["_DefinitionBody"]!,
      ),

    ViewDefinition: ($) =>
      def({
        syntax: seq(
          $["_OptUsageModifiers"]!,
          "view",
          "def",
          optional($["_Identification"]!),
          optional($["_SubclassificationPart"]!),
          choice(
            ";",
            seq(
              "{",
              repeat(
                choice(
                  $["_DefinitionBodyItem"]!,
                  $["ElementFilterMember"]!,
                  $["ExposeMember"]!,
                  $["ViewRenderingMember"]!,
                ),
              ),
              "}",
            ),
          ),
        ),
        symbol: defAttrs("view"),
        queries: definitionStructuralQueries,
        model: definitionModel,
        lints: viewDefinitionLints,
        graphics: () => sysmlNodeGraphics({ stereotype: "view def", fill: "#efebe9", stroke: "#4e342e" }),
      }),

    ViewUsage: ($) =>
      def({
        syntax: seq(
          $["_OptUsageModifiers"]!,
          "view",
          optional($["_UsageDeclaration"]!),
          optional($["_ValuePart"]!),
          choice(
            ";",
            seq(
              "{",
              repeat(
                choice(
                  $["_DefinitionBodyItem"]!,
                  $["ElementFilterMember"]!,
                  $["ExposeMember"]!,
                  $["ViewRenderingMember"]!,
                ),
              ),
              "}",
            ),
          ),
        ),
        symbol: usageAttrs("view"),
        queries: usageQueries,
        model: usageModel,
        lints: viewUsageLints,
        graphics: () => sysmlUsageGraphics({ stereotype: "view", fill: "#efebe9", stroke: "#6d4c41" }),
      }),

    ViewpointDefinition: ($) =>
      def({
        syntax: seq(
          $["_OptUsageModifiers"]!,
          "viewpoint",
          "def",
          optional($["_Identification"]!),
          optional($["_SubclassificationPart"]!),
          $["_RequirementBody"]!,
        ),
        symbol: defAttrs("viewpoint"),
        queries: definitionStructuralQueries,
        model: definitionModel,
        lints: definitionLints,
        graphics: () => sysmlNodeGraphics({ stereotype: "viewpoint def", fill: "#efebe9", stroke: "#3e2723" }),
      }),

    ViewpointUsage: ($) =>
      def({
        syntax: seq(
          $["_OptUsageModifiers"]!,
          "viewpoint",
          optional($["_UsageDeclaration"]!),
          optional($["_ValuePart"]!),
          $["_RequirementBody"]!,
        ),
        symbol: usageAttrs("viewpoint"),
        queries: usageQueries,
        model: usageModel,
        lints: usageLints,
        graphics: () => sysmlUsageGraphics({ stereotype: "viewpoint", fill: "#efebe9", stroke: "#5d4037" }),
      }),

    // =====================================================================
    // RENDERINGS
    // =====================================================================

    RenderingDefinition: ($) =>
      def({
        syntax: seq($["_OptUsageModifiers"]!, "rendering", "def", $["_Definition"]!),
        symbol: defAttrs("rendering"),
        queries: definitionStructuralQueries,
        model: definitionModel,
        lints: definitionLints,
        graphics: () => sysmlNodeGraphics({ stereotype: "rendering def", fill: "#fafafa", stroke: "#424242" }),
      }),

    RenderingUsage: ($) =>
      def({
        syntax: seq($["_OptUsageModifiers"]!, "rendering", $["_Usage"]!),
        symbol: usageAttrs("rendering"),
        queries: usageQueries,
        model: usageModel,
        lints: usageLints,
        graphics: () => sysmlUsageGraphics({ stereotype: "rendering", fill: "#fafafa", stroke: "#616161" }),
      }),

    // =====================================================================
    // EXPRESSIONS (copied from KerML Expressions, flattened)
    // =====================================================================

    OwnedExpressionMember: ($) => field("ownedRelatedElement", $["OwnedExpression"]!),

    OwnedExpression: ($) => $["_Expression"]!,

    _Expression: ($) =>
      choice(
        $["ConditionalExpression"]!,
        $["NullCoalescingExpression"]!,
        $["ImpliesExpression"]!,
        $["OrExpression"]!,
        $["XorExpression"]!,
        $["AndExpression"]!,
        $["EqualityExpression"]!,
        $["ClassificationExpression"]!,
        $["RelationalExpression"]!,
        $["RangeExpression"]!,
        $["AdditiveExpression"]!,
        $["MultiplicativeExpression"]!,
        $["ExponentiationExpression"]!,
        $["UnaryExpression"]!,
        $["ExtentExpression"]!,
        $["MeasurementExpression"]!,
        $["PrimaryExpression"]!,
        $["_BaseExpression"]!,
      ),

    OwnedExpressionReference: ($) => field("ownedRelationship", $["OwnedExpressionMember"]!),

    ConditionalExpression: ($) =>
      prec.right(
        PREC.CONDITIONAL,
        seq(
          field("operator", "if"),
          field("operand", $["_Expression"]!),
          "?",
          field("thenOperand", $["OwnedExpressionReference"]!),
          "else",
          field("elseOperand", $["OwnedExpressionReference"]!),
        ),
      ),

    _NullCoalescingTail: ($) =>
      repeat1(
        seq(field("operator", prec(PREC.NULL_COALESCING, "??")), field("operand", $["ImpliesExpressionReference"]!)),
      ),

    NullCoalescingExpression: ($) =>
      prec.left(PREC.NULL_COALESCING, seq(field("operand", $["_Expression"]!), $["_NullCoalescingTail"]!)),

    ImpliesExpressionReference: ($) => field("ownedRelationship", $["ImpliesExpressionMember"]!),
    ImpliesExpressionMember: ($) => prec.left(PREC.IMPLIES, field("ownedRelatedElement", $["_Expression"]!)),

    _ImpliesTail: ($) =>
      repeat1(
        seq(field("operator", prec(PREC.IMPLIES, "implies")), field("operand", $["ImpliesExpressionReference"]!)),
      ),

    ImpliesExpression: ($) => prec.left(PREC.IMPLIES, seq(field("operand", $["_Expression"]!), $["_ImpliesTail"]!)),

    OrExpressionReference: ($) => field("ownedRelationship", $["OrExpressionMember"]!),
    OrExpressionMember: ($) => field("ownedRelatedElement", $["_Expression"]!),

    _OrTail: ($) =>
      repeat1(
        choice(
          seq(field("operator", prec(PREC.OR, "|")), field("operand", $["_Expression"]!)),
          seq(field("operator", prec(PREC.OR, "or")), field("operand", $["XorExpressionReference"]!)),
        ),
      ),

    OrExpression: ($) => prec.left(PREC.OR, seq(field("operand", $["_Expression"]!), $["_OrTail"]!)),

    XorExpressionReference: ($) => field("ownedRelationship", $["XorExpressionMember"]!),
    XorExpressionMember: ($) => prec.left(PREC.OR, field("ownedRelatedElement", $["_Expression"]!)),

    _XorTail: ($) => repeat1(seq(field("operator", prec(PREC.XOR, "xor")), field("operand", $["_Expression"]!))),

    XorExpression: ($) => prec.left(PREC.XOR, seq(field("operand", $["_Expression"]!), $["_XorTail"]!)),

    _AndTail: ($) =>
      repeat1(
        choice(
          seq(field("operator", prec(PREC.AND, "&")), field("operand", $["_Expression"]!)),
          seq(field("operator", prec(PREC.AND, "and")), field("operand", $["EqualityExpressionReference"]!)),
        ),
      ),

    AndExpression: ($) => prec.left(PREC.AND, seq(field("operand", $["_Expression"]!), $["_AndTail"]!)),

    EqualityExpressionReference: ($) => field("ownedRelationship", $["EqualityExpressionMember"]!),
    EqualityExpressionMember: ($) => prec.left(PREC.AND, field("ownedRelatedElement", $["_Expression"]!)),

    EqualityExpression: ($) =>
      prec.left(
        PREC.EQUALITY,
        seq(
          field("operand", $["_Expression"]!),
          repeat1(seq(field("operator", $["EqualityOperator"]!), field("operand", $["_Expression"]!))),
        ),
      ),

    EqualityOperator: () => choice("==", "!=", "===", "!=="),

    ClassificationExpression: ($) =>
      prec(
        PREC.CLASSIFICATION,
        choice(
          seq(
            field("operand", $["_Expression"]!),
            choice(
              seq(
                field("operator", $["ClassificationTestOperator"]!),
                field("typeReference", $["TypeReferenceMember"]!),
              ),
              seq(field("operator", $["CastOperator"]!), field("typeResult", $["TypeResultMember"]!)),
            ),
          ),
          seq(field("operator", $["ClassificationTestOperator"]!), field("typeReference", $["TypeReferenceMember"]!)),
          seq(
            field("operand", $["MetadataReference"]!),
            field("operator", $["MetaClassificationTestOperator"]!),
            field("typeReference", $["TypeReferenceMember"]!),
          ),
          seq(field("operator", $["CastOperator"]!), field("typeResult", $["TypeResultMember"]!)),
          seq(
            field("operand", $["MetadataReference"]!),
            field("operator", $["MetaCastOperator"]!),
            field("typeResult", $["TypeResultMember"]!),
          ),
        ),
      ),

    ClassificationTestOperator: () => choice("hastype", "istype", "@"),
    MetaClassificationTestOperator: () => "@@",
    CastOperator: () => "as",
    MetaCastOperator: () => "meta",

    MetadataReference: ($) => field("ownedRelationship", $["ElementReferenceMember"]!),

    TypeReferenceMember: ($) => field("ownedRelatedElement", $["TypeReference"]!),
    TypeResultMember: ($) => field("ownedRelatedElement", $["TypeReference"]!),
    TypeReference: ($) => field("ownedRelationship", $["ReferenceTyping"]!),

    ReferenceTyping: ($) =>
      ref({
        syntax: semanticToken("type", field("type", $["QualifiedName"]!)),
        name: (self: SysmlRuleSelf) => self["type"],
        targetKinds: ["Type"],
        resolve: "qualified",
      }),

    RelationalExpression: ($) =>
      prec.left(
        PREC.RELATIONAL,
        seq(
          field("operand", $["_Expression"]!),
          repeat1(seq(field("operator", $["RelationalOperator"]!), field("operand", $["_Expression"]!))),
        ),
      ),
    RelationalOperator: () => prec(PREC.RELATIONAL, choice("<", ">", "<=", ">=")),

    RangeExpression: ($) =>
      prec.left(
        PREC.RANGE,
        seq(field("operand", $["_Expression"]!), field("operator", ".."), field("operand", $["_Expression"]!)),
      ),

    AdditiveExpression: ($) =>
      prec.left(
        PREC.ADDITIVE,
        seq(
          field("operand", $["_Expression"]!),
          repeat1(seq(field("operator", $["AdditiveOperator"]!), field("operand", $["_Expression"]!))),
        ),
      ),
    AdditiveOperator: () => prec(PREC.ADDITIVE, choice("+", "-")),

    MultiplicativeExpression: ($) =>
      prec.left(
        PREC.MULTIPLICATIVE,
        seq(
          field("operand", $["_Expression"]!),
          repeat1(seq(field("operator", $["MultiplicativeOperator"]!), field("operand", $["_Expression"]!))),
        ),
      ),
    MultiplicativeOperator: () => prec(PREC.MULTIPLICATIVE, choice("*", "/", "%")),

    ExponentiationExpression: ($) =>
      prec.right(
        PREC.EXPONENTIATION,
        seq(
          field("base", $["_Expression"]!),
          field("operator", $["ExponentiationOperator"]!),
          field("exponent", $["_Expression"]!),
        ),
      ),
    ExponentiationOperator: () => choice("**", "^"),

    UnaryExpression: ($) =>
      prec(PREC.UNARY, seq(field("operator", $["UnaryOperator"]!), field("operand", $["_Expression"]!))),
    UnaryOperator: () => prec(PREC.UNARY, choice("+", "-", "~", "not")),

    ExtentExpression: ($) =>
      prec(PREC.EXTENT, seq(field("operator", "all"), field("typeResult", $["TypeResultMember"]!))),

    _postfix_operation: ($) =>
      choice(
        seq(".", field("featureChain", $["FeatureChainMember"]!)),
        seq("#", "(", field("indexOperand", $["SequenceExpression"]!), ")"),
        seq(field("operator", "["), field("filterOperand", $["SequenceExpression"]!), "]"),
        seq(
          "->",
          field("invocationType", $["InstantiatedTypeMember"]!),
          choice(
            field("body", $["BodyExpression"]!),
            field("functionRef", $["FunctionReferenceExpression"]!),
            $["_ArgumentList"]!,
          ),
        ),
        seq(".", field("collect", $["BodyExpression"]!)),
        seq(".?", field("select", $["BodyExpression"]!)),
      ),

    _LitOrRef: ($) => choice($["_LiteralExpression"]!, $["FeatureReferenceExpression"]!),

    MeasurementExpression: ($) =>
      prec.left(
        PREC.PRIMARY,
        prec.dynamic(1, seq(field("value", $["_LitOrRef"]!), "[", field("unit", $["_UnitExpression"]!), "]")),
      ),

    _UnitExpression: ($) =>
      choice($["UnitBinaryExpression"]!, $["UnitExponentExpression"]!, $["_UnitPrimaryExpression"]!),

    UnitBinaryExpression: ($) =>
      prec.left(
        PREC.MULTIPLICATIVE,
        seq(
          field("left", $["_UnitExpression"]!),
          field("operator", choice("*", "/")),
          field("right", $["_UnitExpression"]!),
        ),
      ),

    UnitExponentExpression: ($) =>
      prec.right(
        PREC.EXPONENTIATION,
        seq(
          field("base", $["_UnitPrimaryExpression"]!),
          field("operator", choice("^", "**")),
          field("exponent", choice($["LiteralInteger"]!, seq("-", $["LiteralInteger"]!))),
        ),
      ),

    _UnitPrimaryExpression: ($) => choice($["FeatureReferenceExpression"]!, seq("(", $["_UnitExpression"]!, ")")),

    PrimaryExpression: ($) =>
      prec.left(PREC.PRIMARY, seq(field("base", $["_BaseExpression"]!), repeat1($["_postfix_operation"]!))),

    FunctionReferenceExpression: ($) => field("ownedRelationship", $["FunctionReferenceMember"]!),
    FunctionReferenceMember: ($) => field("ownedRelatedElement", $["FunctionReference"]!),
    FunctionReference: ($) => field("ownedRelationship", $["ReferenceTyping"]!),

    FeatureChainMember: ($) =>
      ref({
        syntax: field("memberElement", $["QualifiedName"]!),
        name: (self: SysmlRuleSelf) => self["memberElement"],
        targetKinds: ["Feature"],
        resolve: "qualified",
      }),

    OwnedFeatureChain: ($) => $["_FeatureChain"]!,

    _BaseExpression: ($) =>
      choice(
        $["NullExpression"]!,
        $["_LiteralExpression"]!,
        $["FeatureReferenceExpression"]!,
        $["InvocationExpression"]!,
        $["ConstructorExpression"]!,
        $["BodyExpression"]!,
        seq("(", $["SequenceExpression"]!, ")"),
      ),

    // SysML2 overrides ExpressionBody to use CalculationBody
    BodyExpression: ($) => field("ownedRelationship", $["ExpressionBodyMember"]!),
    ExpressionBodyMember: ($) => field("ownedRelatedElement", $["ExpressionBody"]!),
    ExpressionBody: ($) => $["_CalculationBody"]!,

    SequenceExpression: ($) =>
      seq(
        $["OwnedExpression"]!,
        optional(choice(",", seq(field("operator", ","), field("operand", $["SequenceExpression"]!)))),
      ),

    FeatureReferenceExpression: ($) => field("ownedRelationship", $["FeatureReferenceMember"]!),
    FeatureReferenceMember: ($) =>
      ref({
        syntax: semanticToken("type", field("memberElement", $["QualifiedName"]!)),
        name: (self: SysmlRuleSelf) => self["memberElement"],
        targetKinds: ["Feature"],
        resolve: "qualified",
      }),

    ElementReferenceMember: ($) =>
      ref({
        syntax: field("memberElement", $["QualifiedName"]!),
        name: (self: SysmlRuleSelf) => self["memberElement"],
        targetKinds: ["Element"],
        resolve: "qualified",
      }),

    InvocationExpression: ($) => seq(field("type", $["InstantiatedTypeMember"]!), $["_ArgumentList"]!),
    ConstructorExpression: ($) =>
      seq("new", field("type", $["InstantiatedTypeMember"]!), field("result", $["ConstructorResultMember"]!)),
    ConstructorResultMember: ($) => field("ownedRelatedElement", $["ConstructorResult"]!),
    ConstructorResult: ($) => $["_ArgumentList"]!,

    InstantiatedTypeMember: ($) =>
      choice(
        ref({
          syntax: field("memberElement", $["QualifiedName"]!),
          name: (self: SysmlRuleSelf) => self["memberElement"],
          targetKinds: ["Type"],
          resolve: "qualified",
        }),
        field("ownedRelatedElement", $["OwnedFeatureChain"]!),
      ),

    _FeatureChain: ($) =>
      seq(
        field("chaining", $["OwnedFeatureChaining"]!),
        repeat1(seq(".", field("chaining", $["OwnedFeatureChaining"]!))),
      ),

    OwnedFeatureChaining: ($) =>
      ref({
        syntax: field("chainingFeature", $["QualifiedName"]!),
        name: (self: SysmlRuleSelf) => self["chainingFeature"],
        targetKinds: ["Feature"],
        resolve: "qualified",
      }),

    _ArgumentList: ($) => seq("(", optional(choice($["_PositionalArgumentList"]!, $["_NamedArgumentList"]!)), ")"),

    _PositionalArgumentList: ($) =>
      seq(field("argument", $["ArgumentMember"]!), repeat(seq(",", field("argument", $["ArgumentMember"]!)))),

    ArgumentMember: ($) => field("ownedRelatedElement", $["Argument"]!),
    Argument: ($) => field("ownedRelationship", $["ArgumentValue"]!),

    _NamedArgumentList: ($) =>
      seq(
        field("namedArgument", $["NamedArgumentMember"]!),
        repeat(seq(",", field("namedArgument", $["NamedArgumentMember"]!))),
      ),

    NamedArgumentMember: ($) => field("ownedRelatedElement", $["NamedArgument"]!),
    NamedArgument: ($) =>
      seq(field("parameterRedefinition", $["ParameterRedefinition"]!), "=", field("value", $["ArgumentValue"]!)),

    ParameterRedefinition: ($) =>
      ref({
        syntax: field("redefinedFeature", $["QualifiedName"]!),
        name: (self: SysmlRuleSelf) => self["redefinedFeature"],
        targetKinds: ["Feature"],
        resolve: "qualified",
      }),

    ArgumentValue: ($) => field("ownedRelatedElement", $["OwnedExpression"]!),

    NullExpression: () => choice("null", seq("(", ")")),

    _LiteralExpression: ($) =>
      choice($["LiteralBoolean"]!, $["LiteralString"]!, $["LiteralInteger"]!, $["LiteralReal"]!, $["LiteralInfinity"]!),

    LiteralBoolean: ($) => semanticToken("keyword", field("value", $["BooleanValue"]!)),
    BooleanValue: () => choice("true", "false"),
    LiteralString: ($) => semanticToken("string", field("value", $["STRING_VALUE"]!)),
    LiteralInteger: ($) => semanticToken("number", field("value", $["DECIMAL_VALUE"]!)),
    LiteralReal: ($) => semanticToken("number", field("value", $["RealValue"]!)),
    RealValue: ($) =>
      choice(seq(optional($["DECIMAL_VALUE"]!), ".", choice($["DECIMAL_VALUE"]!, $["EXP_VALUE"]!)), $["EXP_VALUE"]!),
    LiteralInfinity: () => semanticToken("operator", "*"),

    // =====================================================================
    // NAMES
    // =====================================================================

    Name: ($) => choice($["ID"]!, $["UNRESTRICTED_NAME"]!),
    GlobalQualification: () => seq("$", "::"),
    Qualification: ($) => seq($["Name"]!, "::"),
    QualifiedName: ($) =>
      choice(
        seq(optional($["GlobalQualification"]!), field("name", $["Name"]!)),
        prec.left(1, seq($["QualifiedName"]!, "::", field("name", $["Name"]!))),
      ),

    // =====================================================================
    // TERMINALS
    // =====================================================================

    DECIMAL_VALUE: () => semanticToken("number", token(/[0-9]+/)),
    EXP_VALUE: () => semanticToken("number", token(/[0-9]+[eE][+-]?[0-9]+/)),
    ID: () => semanticToken("variable", token(/[a-zA-Z_][a-zA-Z_0-9\u00B2\u00B3\u00B9\u2070-\u2079]*/)),
    UNRESTRICTED_NAME: () => semanticToken("variable", token(/'(?:[^'\\]|\\.)*'/)),
    STRING_VALUE: () => semanticToken("string", token(/"(?:[^"\\]|\\.)*"/)),
    REGULAR_COMMENT: () => semanticToken("comment", token(/\/\*[^*]*\*+([^/*][^*]*\*+)*\//)),
    ML_NOTE: () => semanticToken("comment", token(/\/\/\*[^*]*\*+([^/*][^*]*\*+)*\//)),
    SL_NOTE: () => semanticToken("comment", token(/\/\/(?:[^*\r\n][^\r\n]*)?/)),
  },

  polyglot: sysml2PolyglotConfig,
  tabular: sysml2TabularConfig,
});

export default sysml2Language;
