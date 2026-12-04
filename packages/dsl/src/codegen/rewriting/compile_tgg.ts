// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  PolyglotConfig,
  TGGConstraint,
  TGGRuleOptions,
  type TGGForeignKeySpec,
  type TGGIdentityKey,
  type TGGRelationRole,
} from "../../dsl/language.js";
import type { u32 } from "../../dsl/primitives.js";
import { invertExpression } from "../analysis/inversion.js";
import { getDJB2Hash } from "../shared/utils.js";
import { inferRuleLanguages, registerNodeDomain, runCPA, type CpaConflict, type CpaReport } from "./cpa.js";
import { verifySuiteLosslessness, type LosslessnessReport } from "./losslessness.js";

export {
  inferRuleLanguages,
  registerNodeDomain,
  runCPA,
  verifySuiteLosslessness,
  type CpaConflict,
  type CpaReport,
  type LosslessnessReport,
};

export interface TGGFieldAliasEntry {
  sourceField: string;
  targetField: string;
  aliases?: Record<string, string> | undefined;
}

export interface TGGResolutionRuleManifest {
  ruleName: string;
  sourceLang?: string | undefined;
  targetLang?: string | undefined;
  sourceNodeType: string;
  targetNodeType: string;
  contextSourceType?: string | undefined;
  contextTargetType?: string | undefined;
  identityKeys: TGGIdentityKey[];
  foreignKey?: TGGForeignKeySpec | undefined;
  fieldAliases: TGGFieldAliasEntry[];
  allowCrossLanguageRef: boolean;
  relation: TGGRelationRole;
  priority: number;
}

export interface TGGResolutionManifest {
  rules: TGGResolutionRuleManifest[];
}

export interface CompiledTGGRulePlan {
  ruleName: string;
  sourceLang?: string | undefined;
  targetLang?: string | undefined;
  sourceNodeType: string;
  targetNodeType: string;
  contextSourceType?: string | undefined;
  contextTargetType?: string | undefined;
  sourceTypeId: number;
  targetTypeId: number;
  sourceBindings: Record<string, unknown>;
  targetBindings: Record<string, unknown>;
  constraints: TGGConstraint[];
  identityKeys: TGGIdentityKey[];
  foreignKey?: TGGForeignKeySpec | undefined;
  fieldAliases: TGGFieldAliasEntry[];
  allowCrossLanguageRef: boolean;
  relation: TGGRelationRole;
  rule: TGGRuleOptions;
}

export interface CompiledTGGPlan {
  rules: CompiledTGGRulePlan[];
  typeMaps: Record<string, Record<string, string>>;
  cpaReport: CpaReport;
  losslessnessReport: {
    isFullyLossless: boolean;
    reports: LosslessnessReport[];
    leakedRuleCount: number;
  };
  resolutionManifest: TGGResolutionManifest;
}

export interface CompiledTGGOutput {
  sourceCode: string;
  ruleCount: number;
  ruleNames: string[];
  plan?: CompiledTGGPlan | undefined;
  cpaReport?: CpaReport | undefined;
  losslessnessReport?:
    | {
        isFullyLossless: boolean;
        reports: LosslessnessReport[];
        leakedRuleCount: number;
      }
    | undefined;
}

function stripVarPrefix(v: unknown): string {
  return typeof v === "string" && v.startsWith("__var_") ? v.slice(6) : String(v ?? "");
}

function findBoundProperty(bindings: Record<string, unknown>, v: unknown, fallback: string): string {
  const rawName = stripVarPrefix(v);
  return (
    Object.keys(bindings).find((k) => bindings[k] === v || stripVarPrefix(bindings[k]) === rawName || k === rawName) ||
    rawName ||
    fallback
  );
}

function formatFloatLiteral(n: number): string {
  if (!Number.isFinite(n)) return "0.0";
  const s = String(n);
  return s.includes(".") || s.includes("e") || s.includes("E") ? s : `${s}.0`;
}

function compileAlgebraicExprToAS(
  exprStr: string,
  inputVarIdent: string,
  boundVarExprs?: Record<string, string>,
): string {
  let s = String(exprStr || "").trim();
  if (!s) return inputVarIdent;
  const eqIdx = s.indexOf("==");
  if (eqIdx !== -1) {
    s = s.slice(eqIdx + 2).trim();
  } else {
    const assignIdx = s.indexOf("=");
    if (assignIdx !== -1) {
      s = s.slice(assignIdx + 1).trim();
    }
  }
  s = s.replace(/\b([a-zA-Z_]\w*|\d+(?:\.\d+)?)\s*(?:\*\*|\^)\s*(\d+(?:\.\d+)?)\b/g, "Math.pow($1, $2)");
  const mathFuncs = new Set(["sqrt", "pow", "exp", "log", "ln", "abs", "sin", "cos", "tan", "min", "max"]);
  s = s.replace(/(Math\.)?\b([a-zA-Z_]\w*)\b/g, (fullMatch, mathPrefix, ident) => {
    if (mathPrefix) return fullMatch;
    if (ident === "Math") return "Math";
    if (mathFuncs.has(ident)) return ident === "ln" ? "Math.log" : `Math.${ident}`;
    if (boundVarExprs && boundVarExprs[ident] !== undefined) {
      return boundVarExprs[ident]!;
    }
    return inputVarIdent;
  });
  return s;
}

function buildBoundVarExprMap(
  bindings: Record<string, unknown>,
  nodeVarIdent: string,
  primaryProp: string,
  primaryVarIdent: string,
): Record<string, string> {
  const map: Record<string, string> = {};
  const primaryBoundVar = stripVarPrefix(bindings[primaryProp]);
  for (const [propName, boundVal] of Object.entries(bindings)) {
    const rawVar = stripVarPrefix(boundVal);
    if (propName === primaryProp || (rawVar && rawVar === primaryBoundVar)) {
      map[propName] = primaryVarIdent;
      if (rawVar) map[rawVar] = primaryVarIdent;
    } else {
      const propHash = getDJB2Hash(propName) as u32;
      const loadExpr = `graph.model.getProperty<f64>(${nodeVarIdent}, ${propHash} as u32)`;
      map[propName] = loadExpr;
      if (rawVar) map[rawVar] = loadExpr;
    }
  }
  return map;
}

/**
 * Compiles declarative Triple Graph Grammar (TGG) rules into an Ahead-Of-Time (AOT)
 * AssemblyScript transformation kernel with bidirectional forward/backward matching,
 * correspondence indexing, and O(ΔN) incremental propagation.
 *
 * Academic Citations:
 *   - Schürr, A. (1994). "Specification of graph translators with triple graph grammars."
 *     In International Workshop on Graph-Theoretic Concepts in Computer Science (WG '94),
 *     LNCS 903, pp. 151–163. Springer. DOI: 10.1007/3-540-59071-4_45.
 *   - Greenyer, J., & Kindler, E. (2010). "Comparing operational execution strategies for
 *     triple graph grammars." Software & Systems Modeling, 9(4), pp. 441–469.
 *     DOI: 10.1007/s10270-009-0140-2.
 *
 * ModelScript Architectural Rationale:
 *   ModelScript operates as a unified polyglot platform across multi-domain engineering languages
 *   (e.g., Modelica 3.x, SysML v2, STEP AP242, OWL2 ontologies). TGG rules provide mathematically
 *   rigorous, bidirectional model transformations that ensure inter-model consistency without
 *   writing error-prone point-to-point imperatively paired translators.
 *
 * Modifications:
 *   - Compiles declarative rule specifications directly to an in-WASM AssemblyScript runtime kernel.
 *   - Integrates bidirectional correspondence mapping directly into the linear memory CST database.
 *   - Supports O(ΔN) incremental delta propagation driven by Salsa query invalidation.
 *   - Automates Critical Pair Analysis (CPA) for confluence and formal information-losslessness verification.
 */
export function compileTGGRules(
  config: PolyglotConfig | TGGRuleOptions[],
  options: {
    sourceLang?: string | undefined;
    targetLang?: string | undefined;
    strictCpa?: boolean | undefined;
    verifyLossless?: boolean | undefined;
    syntaxTypes?: Map<string, number> | Record<string, number> | undefined;
  } = {},
): CompiledTGGOutput {
  const allRules: TGGRuleOptions[] = Array.isArray(config) ? config : config.rules || [];
  const _typeMaps = !Array.isArray(config) ? config.typeMaps || {} : {};

  // Helper Proxy to evaluate pattern builder functions during compilation
  const $proxy = new Proxy(
    {},
    {
      get:
        (_, prop: string) =>
        (...args: unknown[]) => {
          let bindings: Record<string, unknown> = {};
          if (args.length === 1 && typeof args[0] === "object" && args[0] !== null) {
            bindings = args[0] as Record<string, unknown>;
          } else if (
            args.length >= 2 &&
            typeof args[0] === "string" &&
            typeof args[1] === "object" &&
            args[1] !== null
          ) {
            bindings = { predicate: args[0], ...(args[1] as Record<string, unknown>) };
          } else if (args.length === 1 && typeof args[0] === "string") {
            bindings = { predicate: args[0] };
          }
          return {
            nodeType: prop,
            bindings,
          };
        },
    },
  ) as unknown as import("../../dsl/language.js").TGGPatternBuilderProxy;

  const vProxy = (name: string) => `__var_${name}`;

  const lookupSyntaxType = (nodeType: string): number | undefined => {
    if (!options.syntaxTypes) return undefined;
    if (options.syntaxTypes instanceof Map) {
      return options.syntaxTypes.get(nodeType);
    }
    return Object.prototype.hasOwnProperty.call(options.syntaxTypes, nodeType)
      ? options.syntaxTypes[nodeType]
      : undefined;
  };

  // Track 16-bit truncated node type hashes to prevent silent collisions across distinct node types
  const usedHash16ToType = new Map<number, string>();
  const resolvedNodeTypeHash = new Map<string, number>();
  const getCollisionFreeNodeHash = (nodeType: string): number => {
    const existing = resolvedNodeTypeHash.get(nodeType);
    if (existing !== undefined) return existing;
    const syntaxId = lookupSyntaxType(nodeType);
    if (syntaxId !== undefined && syntaxId > 0) {
      const h = syntaxId >>> 0;
      usedHash16ToType.set(h & 0xffff, nodeType);
      resolvedNodeTypeHash.set(nodeType, h);
      return h;
    }
    let h = getDJB2Hash(nodeType) >>> 0;
    let h16 = h & 0xffff;
    while (h16 === 0 || (usedHash16ToType.has(h16) && usedHash16ToType.get(h16) !== nodeType)) {
      h = (h + 1) >>> 0;
      h16 = h & 0xffff;
    }
    usedHash16ToType.set(h16, nodeType);
    resolvedNodeTypeHash.set(nodeType, h);
    return h;
  };

  // Evaluate and infer languages for all rules
  const evaluatedRules = allRules.map((rule, rIdx) => {
    const evaluatedSource = (typeof rule.source === "function" ? rule.source($proxy, vProxy) : rule.source) as
      { nodeType?: string; bindings?: Record<string, unknown> } | undefined;
    const evaluatedTarget = (typeof rule.target === "function" ? rule.target($proxy, vProxy) : rule.target) as
      { nodeType?: string; bindings?: Record<string, unknown> } | undefined;
    const constraints: TGGConstraint[] = typeof rule.where === "function" ? rule.where(vProxy) : rule.where || [];
    const { sourceLang, targetLang } = inferRuleLanguages(rule, evaluatedSource, evaluatedTarget, constraints);
    const sourceNodeType = evaluatedSource?.nodeType || "UnknownNode";
    const targetNodeType = evaluatedTarget?.nodeType || "UnknownNode";

    return {
      rule,
      ruleName: rule.name || `rule_${rIdx}`,
      rIdx,
      evaluatedSource,
      evaluatedTarget,
      constraints,
      sourceLang,
      targetLang,
      sourceNodeType,
      targetNodeType,
      sourceNodeHash: getCollisionFreeNodeHash(sourceNodeType),
      targetNodeHash: getCollisionFreeNodeHash(targetNodeType),
      priority: rule.priority ?? 0,
    };
  });

  // Filter rules if targetLang or sourceLang option is specified
  const activeRules = evaluatedRules.filter((r) => {
    if (options.targetLang && r.targetLang && r.targetLang !== options.targetLang) {
      return false;
    }
    if (options.sourceLang && r.sourceLang && r.sourceLang !== options.sourceLang) {
      return false;
    }
    return true;
  });

  for (const r of activeRules) {
    if (r.sourceLang && r.sourceNodeType && r.sourceNodeType !== "UnknownNode") {
      registerNodeDomain(r.sourceNodeType, r.sourceLang);
    }
    if (r.targetLang && r.targetNodeType && r.targetNodeType !== "UnknownNode") {
      registerNodeDomain(r.targetNodeType, r.targetLang);
    }
  }

  const rulesToCompile = activeRules.map((r) => r.rule);

  // 1. Run Ahead-of-Time Critical Pair Analysis
  const cpaReport = runCPA(rulesToCompile);

  // 1b. Run Automated Round-Trip Losslessness Proofs
  const losslessnessReport = verifySuiteLosslessness(rulesToCompile);
  if (options.strictCpa && cpaReport.hasConflicts) {
    const errorConflicts = cpaReport.conflicts.filter((c) => c.severity === "error" || c.kind === "overlap");
    if (errorConflicts.length > 0) {
      throw new Error(
        `Critical Pair Analysis failed with ${errorConflicts.length} error(s):\n` +
          errorConflicts.map((c) => `  - [${c.kind}] ${c.description}`).join("\n"),
      );
    }
  }

  const ruleNames: string[] = [];
  const ruleReconcileMeta: {
    srcPropHash: u32;
    tgtPropHash: u32;
    hasPhysBounds: boolean;
    minStr: string;
    maxStr: string;
    strategyCode?: number | undefined;
  }[] = [];

  let code = `// ============================================================================\n`;
  code += `// AOT Compiled Triple Graph Grammar (TGG) Polyglot Transformation Kernel\n`;
  code += `// ============================================================================\n`;
  code += `import { CorrespondenceIndex, CORR_FLAG_SYNCED, CORR_FLAG_STALE, CORR_FLAG_CONFLICT } from "./correspondence";\n`;
  code += `import { PolyglotArena } from "./polyglot_arena";\n`;
  code += `import { stringPool_internUtf8, stringPool_concatRawIds, stringPool_stripPrefixId } from "./string_pool";\n`;
  code += `import { graph, ModelAPI } from "./graph";\n`;
  code += `import { getNodeType, getNodeFirstChild, getNodeNextSibling, ast_createNode, atomicChunkAlloc } from "./arena";\n`;
  code += `import { tgg_reconcile_scalar, tgg_reconcile_interval, tgg_reconcile_physics_simplex } from "./tgg_reconciler";\n\n`;

  for (let idx = 0; idx < activeRules.length; idx++) {
    const r = activeRules[idx]!;
    const ruleName = r.ruleName;
    ruleNames.push(ruleName);

    const evaluatedSource = r.evaluatedSource;
    const evaluatedTarget = r.evaluatedTarget;
    const constraints = r.constraints;
    const sourceNodeHash = r.sourceNodeHash;
    const targetNodeHash = r.targetNodeHash;
    const srcBindings = evaluatedSource?.bindings || {};
    const tgtBindings = evaluatedTarget?.bindings || {};

    // Infer numeric (f64) property names from constraints & literal bindings so AOT codegen
    // emits getProperty<f64>/setProperty<f64> instead of truncating floats to <u32>.
    const numericVars = new Set<string>();
    const numericProps = new Set<string>();
    for (const [k, v] of Object.entries(srcBindings)) {
      if (typeof v === "number") numericProps.add(k);
    }
    for (const [k, v] of Object.entries(tgtBindings)) {
      if (typeof v === "number") numericProps.add(k);
    }
    for (const c of constraints) {
      if (c.kind === "reconcile" || c.kind === "reconcilePhysics" || c.kind === "invertible" || c.kind === "compute") {
        for (const arg of c.args) {
          if (typeof arg === "string" && arg.startsWith("__var_")) {
            numericVars.add(arg);
            numericProps.add(stripVarPrefix(arg));
          }
        }
      }
    }
    for (const [k, v] of Object.entries(srcBindings)) {
      if (typeof v === "string" && numericVars.has(v)) numericProps.add(k);
    }
    for (const [k, v] of Object.entries(tgtBindings)) {
      if (typeof v === "string" && numericVars.has(v)) numericProps.add(k);
    }

    // Evaluate optional rule.context parent node types for runtime parentSlot verification
    const rawCtx = r.rule.context;
    const evalCtx = typeof rawCtx === "function" ? rawCtx($proxy, vProxy) : rawCtx;
    const ctxSrcPat = typeof evalCtx?.source === "function" ? evalCtx.source($proxy, vProxy) : evalCtx?.source;
    const ctxTgtPat = typeof evalCtx?.target === "function" ? evalCtx.target($proxy, vProxy) : evalCtx?.target;
    const ctxSrcHash = ctxSrcPat?.nodeType ? getCollisionFreeNodeHash(ctxSrcPat.nodeType) & 0xffff : 0;
    const ctxTgtHash = ctxTgtPat?.nodeType ? getCollisionFreeNodeHash(ctxTgtPat.nodeType) & 0xffff : 0;

    // Forward transformation
    code += `// --- Rule ${idx}: ${ruleName} (Forward) ---\n`;
    code += `export function tgg_forward_${ruleName}(sourceNodeId: u32, corr: CorrespondenceIndex, arena: PolyglotArena, parentSlot: u32 = 0xFFFFFFFF): u32 {\n`;
    code += `  if (sourceNodeId == 0) return 0;\n`;
    if (ctxSrcHash !== 0) {
      code += `  // Context precondition: verify parentSlot source node matches '${ctxSrcPat.nodeType}'\n`;
      code += `  if (parentSlot != 0xFFFFFFFF) {\n`;
      code += `    let __ctxSrcNode = corr.getSource(parentSlot);\n`;
      code += `    if (__ctxSrcNode == 0 || getNodeType(__ctxSrcNode) != (${ctxSrcHash} as u16)) return 0;\n`;
      code += `  }\n`;
    }
    code += `  \n`;
    code += `  // Check if target already created in correspondence index\n`;
    code += `  let existingTarget = corr.findBySource(sourceNodeId);\n`;
    code += `  if (existingTarget != 0) return existingTarget;\n\n`;

    // Guard: Verify literal source bindings
    for (const [srcProp, srcVal] of Object.entries(srcBindings)) {
      const srcPropHash = getDJB2Hash(srcProp) as u32;
      if (typeof srcVal === "string" && !srcVal.startsWith("__var_")) {
        code += `  if (graph.model.getProperty<u32>(sourceNodeId, ${srcPropHash} as u32) != ${getDJB2Hash(srcVal)} as u32) return 0;\n`;
      } else if (typeof srcVal === "number") {
        code += `  if (graph.model.getProperty<f64>(sourceNodeId, ${srcPropHash} as u32) != ${srcVal}) return 0;\n`;
      } else if (typeof srcVal === "boolean") {
        code += `  if (graph.model.getProperty<u32>(sourceNodeId, ${srcPropHash} as u32) != ${srcVal ? 1 : 0} as u32) return 0;\n`;
      }
    }

    // Verify Negative Application Conditions (NACs) BEFORE allocating targetNodeId to avoid leaking orphan nodes
    for (const c of constraints) {
      if (c.kind === "not") {
        const [forbiddenPattern] = c.args;
        const evaluatedForbidden =
          typeof forbiddenPattern === "function" ? forbiddenPattern($proxy, vProxy) : forbiddenPattern;
        const forbiddenType = evaluatedForbidden?.nodeType || String(forbiddenPattern);
        const forbiddenHash = getCollisionFreeNodeHash(forbiddenType);
        code += `  // NAC: Verify forbidden pattern '${forbiddenType}' is absent\n`;
        code += `  {\n`;
        code += `    let checkChild = getNodeFirstChild(sourceNodeId);\n`;
        code += `    while (checkChild != 0) {\n`;
        code += `      if (getNodeType(checkChild) == ((${forbiddenHash} & 0xffff) as u16)) return 0;\n`;
        code += `      checkChild = getNodeNextSibling(checkChild);\n`;
        code += `    }\n`;
        code += `  }\n`;
      }
    }

    // Allocate target AST node
    code += `  let targetNodeId = graph.model.create((${targetNodeHash} & 0xffff) as u16);\n\n`;

    // Emit real AST property assignments from bindings
    for (const [tgtProp, tgtVal] of Object.entries(tgtBindings)) {
      const tgtPropHash = getDJB2Hash(tgtProp) as u32;
      if (typeof tgtVal === "string" && tgtVal.startsWith("__var_")) {
        const matchedSrcAttr = Object.keys(srcBindings).find((k) => srcBindings[k] === tgtVal);
        if (matchedSrcAttr) {
          const srcPropHash = getDJB2Hash(matchedSrcAttr) as u32;
          const propTy = numericProps.has(tgtProp) || numericProps.has(matchedSrcAttr) ? "f64" : "u32";
          code += `  let __val_${tgtProp} = graph.model.getProperty<${propTy}>(sourceNodeId, ${srcPropHash} as u32);\n`;
          code += `  graph.model.setProperty<${propTy}>(targetNodeId, ${tgtPropHash} as u32, __val_${tgtProp});\n`;
        }
      } else if (typeof tgtVal === "boolean") {
        code += `  graph.model.setProperty<u32>(targetNodeId, ${tgtPropHash} as u32, ${tgtVal ? 1 : 0} as u32);\n`;
      } else if (typeof tgtVal === "number") {
        code += `  graph.model.setProperty<f64>(targetNodeId, ${tgtPropHash} as u32, ${tgtVal});\n`;
      } else if (typeof tgtVal === "string") {
        code += `  graph.model.setProperty<u32>(targetNodeId, ${tgtPropHash} as u32, ${getDJB2Hash(tgtVal)} as u32);\n`;
      }
    }

    // Process constraints
    for (let cIdx = 0; cIdx < constraints.length; cIdx++) {
      const c = constraints[cIdx]!;
      if (c.kind === "eq") {
        const [a, b] = c.args;
        code += `  // Constraint: eq(${a}, ${b})\n`;
        const aName = stripVarPrefix(a);
        const bName = stripVarPrefix(b);
        const srcProp = Object.keys(srcBindings).find(
          (k) => srcBindings[k] === a || k === aName || srcBindings[k] === b || k === bName,
        );
        const tgtProp = Object.keys(tgtBindings).find(
          (k) => tgtBindings[k] === b || k === bName || tgtBindings[k] === a || k === aName,
        );
        if (srcProp && tgtProp) {
          const srcPropHash = getDJB2Hash(srcProp) as u32;
          const tgtPropHash = getDJB2Hash(tgtProp) as u32;
          const propTy = numericProps.has(srcProp) || numericProps.has(tgtProp) ? "f64" : "u32";
          code += `  let __eqVal_fwd_${idx}_${cIdx} = graph.model.getProperty<${propTy}>(sourceNodeId, ${srcPropHash} as u32);\n`;
          if (propTy === "f64") {
            code += `  if (!isNaN(__eqVal_fwd_${idx}_${cIdx})) {\n`;
          } else {
            code += `  if (__eqVal_fwd_${idx}_${cIdx} != 0) {\n`;
          }
          code += `    graph.model.setProperty<${propTy}>(targetNodeId, ${tgtPropHash} as u32, __eqVal_fwd_${idx}_${cIdx});\n`;
          code += `  }\n`;
        }
      } else if (c.kind === "defaultVal") {
        const [targetVar, defVal] = c.args;
        const tgtProp = findBoundProperty(tgtBindings, targetVar, stripVarPrefix(targetVar));
        const propHash = getDJB2Hash(tgtProp) as u32;
        if (typeof defVal === "boolean") {
          code += `  if (graph.model.getProperty<u32>(targetNodeId, ${propHash} as u32) == 0) {\n`;
          code += `    graph.model.setProperty<u32>(targetNodeId, ${propHash} as u32, ${defVal ? 1 : 0} as u32);\n`;
          code += `  }\n`;
        } else if (typeof defVal === "number") {
          code += `  if (graph.model.getProperty<f64>(targetNodeId, ${propHash} as u32) == 0.0) {\n`;
          code += `    graph.model.setProperty<f64>(targetNodeId, ${propHash} as u32, ${defVal});\n`;
          code += `  }\n`;
        } else if (typeof defVal === "string") {
          code += `  if (graph.model.getProperty<u32>(targetNodeId, ${propHash} as u32) == 0) {\n`;
          code += `    graph.model.setProperty<u32>(targetNodeId, ${propHash} as u32, ${getDJB2Hash(defVal)} as u32);\n`;
          code += `  }\n`;
        }
      } else if (c.kind === "typeMap") {
        const [sourceVar, targetVar, mapKey] = c.args;
        const srcProp = findBoundProperty(srcBindings, sourceVar, "type");
        const tgtProp = findBoundProperty(tgtBindings, targetVar, "type");
        const srcPropHash = getDJB2Hash(srcProp) as u32;
        const tgtPropHash = getDJB2Hash(tgtProp) as u32;
        const mapObj: Record<string, string> | undefined =
          typeof mapKey === "string"
            ? _typeMaps[mapKey]
            : typeof mapKey === "object" && mapKey !== null
              ? (mapKey as Record<string, string>)
              : undefined;
        code += `  // Type mapping: ${srcProp} -> ${tgtProp} using ${typeof mapKey === "string" ? mapKey : "custom map"}\n`;
        code += `  let __srcType_${idx}_${cIdx} = graph.model.getProperty<u32>(sourceNodeId, ${srcPropHash} as u32);\n`;
        code += `  let __mappedType_${idx}_${cIdx} = __srcType_${idx}_${cIdx};\n`;
        if (mapObj) {
          for (const [k, v] of Object.entries(mapObj)) {
            code += `  if (__srcType_${idx}_${cIdx} == ${getDJB2Hash(k)} as u32) __mappedType_${idx}_${cIdx} = ${getDJB2Hash(String(v))} as u32;\n`;
          }
        }
        code += `  graph.model.setProperty<u32>(targetNodeId, ${tgtPropHash} as u32, __mappedType_${idx}_${cIdx});\n`;
      } else if (c.kind === "formatUri") {
        const [idVar, prefix, targetVar] = c.args;
        const srcProp = findBoundProperty(srcBindings, idVar, "id");
        const tgtProp = findBoundProperty(tgtBindings, targetVar, "iri");
        const srcPropHash = getDJB2Hash(srcProp) as u32;
        const tgtPropHash = getDJB2Hash(tgtProp) as u32;
        const prefixStr = prefix ? String(prefix) : "";
        const prefixHash = prefixStr ? (getDJB2Hash(prefixStr) as u32) : 0;
        code += `  // Format URI: ${targetVar} = ${JSON.stringify(prefix)} + ${idVar}\n`;
        code += `  let __idVal_${idx}_${cIdx} = graph.model.getProperty<u32>(sourceNodeId, ${srcPropHash} as u32);\n`;
        code += `  let __uriVal_${idx}_${cIdx}: u32 = 0;\n`;
        code += `  if (__idVal_${idx}_${cIdx} != 0) {\n`;
        code += `    if (arena.stringPoolPtr != 0) {\n`;
        if (prefixStr.length > 0) {
          code += `      let __prefBuf_${idx}_${cIdx} = String.UTF8.encode(${JSON.stringify(prefixStr)});\n`;
          code += `      let __prefId_${idx}_${cIdx} = stringPool_internUtf8(arena.stringPoolPtr, changetype<usize>(__prefBuf_${idx}_${cIdx}), __prefBuf_${idx}_${cIdx}.byteLength as u32);\n`;
          code += `      __uriVal_${idx}_${cIdx} = stringPool_concatRawIds(arena.stringPoolPtr, __prefId_${idx}_${cIdx}, __idVal_${idx}_${cIdx});\n`;
        } else {
          code += `      __uriVal_${idx}_${cIdx} = __idVal_${idx}_${cIdx};\n`;
        }
        code += `    } else {\n`;
        code += `      __uriVal_${idx}_${cIdx} = __idVal_${idx}_${cIdx} ^ (${prefixHash} as u32);\n`;
        code += `    }\n`;
        code += `  }\n`;
        code += `  graph.model.setProperty<u32>(targetNodeId, ${tgtPropHash} as u32, __uriVal_${idx}_${cIdx});\n`;
      } else if (c.kind === "mapList") {
        const [sourceListVar, targetListVar, mapper] = c.args;
        const srcProp = findBoundProperty(srcBindings, sourceListVar, "items");
        const tgtProp = findBoundProperty(tgtBindings, targetListVar, "items");
        const srcPropHash = getDJB2Hash(srcProp) as u32;
        const tgtPropHash = getDJB2Hash(tgtProp) as u32;
        const mapperRule =
          typeof mapper === "string" && activeRules.some((ar) => ar.ruleName === mapper) ? mapper : null;
        code += `  // Map List: ${sourceListVar} -> ${targetListVar}\n`;
        code += `  {\n`;
        code += `    let __listVal_fwd_${idx}_${cIdx} = graph.model.getProperty<u32>(sourceNodeId, ${srcPropHash} as u32);\n`;
        code += `    if (__listVal_fwd_${idx}_${cIdx} != 0) {\n`;
        code += `      graph.model.setProperty<u32>(targetNodeId, ${tgtPropHash} as u32, __listVal_fwd_${idx}_${cIdx});\n`;
        code += `    }\n`;
        code += `    let __item_fwd_${idx}_${cIdx} = getNodeFirstChild(sourceNodeId);\n`;
        code += `    while (__item_fwd_${idx}_${cIdx} != 0) {\n`;
        if (mapperRule) {
          code += `      let __mapped_fwd_${idx}_${cIdx} = tgg_forward_${mapperRule}(__item_fwd_${idx}_${cIdx}, corr, arena, parentSlot);\n`;
        } else {
          code += `      let __mapped_fwd_${idx}_${cIdx} = tgg_forward_dispatch(getNodeType(__item_fwd_${idx}_${cIdx}) as u32, __item_fwd_${idx}_${cIdx}, corr, arena, 0, parentSlot);\n`;
        }
        code += `      if (__mapped_fwd_${idx}_${cIdx} == 0) {\n`;
        code += `        __mapped_fwd_${idx}_${cIdx} = graph.model.clone(__item_fwd_${idx}_${cIdx}, true);\n`;
        code += `      }\n`;
        code += `      if (__mapped_fwd_${idx}_${cIdx} != 0) {\n`;
        code += `        graph.model.appendChild(targetNodeId, __mapped_fwd_${idx}_${cIdx});\n`;
        code += `      }\n`;
        code += `      __item_fwd_${idx}_${cIdx} = getNodeNextSibling(__item_fwd_${idx}_${cIdx});\n`;
        code += `    }\n`;
        code += `  }\n`;
      } else if (c.kind === "compute") {
        const [targetVar, queryName, sourceVar] = c.args;
        const srcProp = findBoundProperty(srcBindings, sourceVar, "value");
        const tgtProp = findBoundProperty(tgtBindings, targetVar, "value");
        const srcPropHash = getDJB2Hash(srcProp) as u32;
        const tgtPropHash = getDJB2Hash(tgtProp) as u32;
        const queryHash = getDJB2Hash(String(queryName || "compute")) as u32;
        code += `  // Compute: ${targetVar} = query("${queryName}", ${sourceVar})\n`;
        code += `  {\n`;
        code += `    let __compVal_fwd_${idx}_${cIdx} = graph.model.compute(sourceNodeId, ${queryHash} as u32);\n`;
        code += `    if (__compVal_fwd_${idx}_${cIdx} == 0) {\n`;
        code += `      __compVal_fwd_${idx}_${cIdx} = graph.model.getProperty<u32>(sourceNodeId, ${srcPropHash} as u32);\n`;
        code += `    }\n`;
        code += `    graph.model.setProperty<u32>(targetNodeId, ${tgtPropHash} as u32, __compVal_fwd_${idx}_${cIdx});\n`;
        code += `  }\n`;
      } else if (c.kind === "not") {
        // Already verified before targetNodeId allocation above
      } else if (c.kind === "path") {
        const [sourceVar, pathString, targetVar] = c.args;
        const srcProp = findBoundProperty(srcBindings, sourceVar, "source");
        const tgtProp = findBoundProperty(tgtBindings, targetVar, "target");
        const srcPropHash = getDJB2Hash(srcProp) as u32;
        const tgtPropHash = getDJB2Hash(tgtProp) as u32;
        const segments = String(pathString || "")
          .split(/[./]+/)
          .map((s) => s.trim())
          .filter(Boolean);
        code += `  // Property path: ${sourceVar} --[${pathString}]--> ${targetVar}\n`;
        code += `  {\n`;
        code += `    let __pathCurr_fwd_${idx}_${cIdx}: u32 = sourceNodeId;\n`;
        for (let sIdx = 0; sIdx < segments.length; sIdx++) {
          const segHash = getDJB2Hash(segments[sIdx]!) as u32;
          code += `    if (__pathCurr_fwd_${idx}_${cIdx} != 0) {\n`;
          code += `      let __nextHop_${idx}_${cIdx}_${sIdx} = graph.model.resolveHash(__pathCurr_fwd_${idx}_${cIdx}, ${segHash} as u32);\n`;
          code += `      if (__nextHop_${idx}_${cIdx}_${sIdx} == 0) {\n`;
          code += `        __nextHop_${idx}_${cIdx}_${sIdx} = graph.model.getProperty<u32>(__pathCurr_fwd_${idx}_${cIdx}, ${segHash} as u32);\n`;
          code += `      }\n`;
          code += `      __pathCurr_fwd_${idx}_${cIdx} = __nextHop_${idx}_${cIdx}_${sIdx};\n`;
          code += `    }\n`;
        }
        code += `    if (__pathCurr_fwd_${idx}_${cIdx} == 0 || __pathCurr_fwd_${idx}_${cIdx} == sourceNodeId) {\n`;
        code += `      __pathCurr_fwd_${idx}_${cIdx} = graph.model.getProperty<u32>(sourceNodeId, ${srcPropHash} as u32);\n`;
        code += `    }\n`;
        code += `    if (__pathCurr_fwd_${idx}_${cIdx} != 0) {\n`;
        code += `      graph.model.setProperty<u32>(targetNodeId, ${tgtPropHash} as u32, __pathCurr_fwd_${idx}_${cIdx});\n`;
        code += `    }\n`;
        code += `  }\n`;
      } else if (c.kind === "forEach") {
        const [collectionVar, itemVar, bodyConstraints] = c.args;
        const srcProp = findBoundProperty(srcBindings, collectionVar, "children");
        const tgtProp = findBoundProperty(tgtBindings, collectionVar, srcProp);
        const srcPropHash = getDJB2Hash(srcProp) as u32;
        const tgtPropHash = getDJB2Hash(tgtProp) as u32;
        code += `  // Multi-amalgamation: forEach ${itemVar} in ${collectionVar}\n`;
        code += `  {\n`;
        code += `    let __collVal_fwd_${idx}_${cIdx} = graph.model.getProperty<u32>(sourceNodeId, ${srcPropHash} as u32);\n`;
        code += `    if (__collVal_fwd_${idx}_${cIdx} != 0) {\n`;
        code += `      graph.model.setProperty<u32>(targetNodeId, ${tgtPropHash} as u32, __collVal_fwd_${idx}_${cIdx});\n`;
        code += `    }\n`;
        code += `    let __child_${idx}_${cIdx} = getNodeFirstChild(sourceNodeId);\n`;
        code += `    while (__child_${idx}_${cIdx} != 0) {\n`;
        code += `      let __mappedChild_${idx}_${cIdx} = tgg_forward_dispatch(getNodeType(__child_${idx}_${cIdx}) as u32, __child_${idx}_${cIdx}, corr, arena, 0, parentSlot);\n`;
        code += `      if (__mappedChild_${idx}_${cIdx} == 0) {\n`;
        code += `        __mappedChild_${idx}_${cIdx} = graph.model.clone(__child_${idx}_${cIdx}, true);\n`;
        code += `      }\n`;
        if (Array.isArray(bodyConstraints)) {
          for (let bIdx = 0; bIdx < bodyConstraints.length; bIdx++) {
            const bc = bodyConstraints[bIdx];
            if (bc && bc.kind === "eq" && Array.isArray(bc.args)) {
              const bPropA = getDJB2Hash(stripVarPrefix(bc.args[0]) || "value") as u32;
              const bPropB = getDJB2Hash(stripVarPrefix(bc.args[1]) || "value") as u32;
              code += `      let __bVal_fwd_${idx}_${cIdx}_${bIdx} = graph.model.getProperty<u32>(__child_${idx}_${cIdx}, ${bPropA} as u32);\n`;
              code += `      if (__bVal_fwd_${idx}_${cIdx}_${bIdx} != 0) {\n`;
              code += `        graph.model.setProperty<u32>(__mappedChild_${idx}_${cIdx}, ${bPropB} as u32, __bVal_fwd_${idx}_${cIdx}_${bIdx});\n`;
              code += `      }\n`;
            }
          }
        }
        code += `      if (__mappedChild_${idx}_${cIdx} != 0) {\n`;
        code += `        graph.model.appendChild(targetNodeId, __mappedChild_${idx}_${cIdx});\n`;
        code += `      }\n`;
        code += `      __child_${idx}_${cIdx} = getNodeNextSibling(__child_${idx}_${cIdx});\n`;
        code += `    }\n`;
        code += `  }\n`;
      } else if (c.kind === "reconcile") {
        const [sourceVar, targetVar, strategy] = c.args;
        code += `  // Conflict reconciliation policy: ${sourceVar} <-> ${targetVar} (${strategy})\n`;
      } else if (c.kind === "reconcilePhysics") {
        const [sourceVar, targetVar, bounds] = c.args as [string, string, { min?: number; max?: number }?];
        code += `  // Physics reconciliation policy: ${sourceVar} <-> ${targetVar} bounds=[${bounds?.min ?? -1e9}, ${bounds?.max ?? 1e9}]\n`;
      } else if (c.kind === "complement") {
        const [fields] = c.args as [string[]?];
        code += `  // Shadow complement preserved fields: [${(fields || []).join(", ")}]\n`;
      } else if (c.kind === "invertible") {
        const [fwd, bwd] = c.args;
        const tgtDefaultProp = Object.keys(tgtBindings)[0] || "value";
        const inv = invertExpression(String(fwd || ""), tgtDefaultProp);
        const srcProp = findBoundProperty(srcBindings, inv.sourceVar || Object.keys(srcBindings)[0], "value");
        const tgtProp = findBoundProperty(tgtBindings, inv.targetVar || tgtDefaultProp, "value");
        const srcPropHash = getDJB2Hash(srcProp) as u32;
        const tgtPropHash = getDJB2Hash(tgtProp) as u32;
        code += `  // Invertible constraint: forward='${fwd}' backward='${bwd || inv.invertedExpr || "auto-derived"}'\n`;
        if (inv.kind === "prefix") {
          const prefixMatch = String(fwd || "")
            .trim()
            .match(/^"([^"]+)"/);
          const prefixStr = prefixMatch ? prefixMatch[1]! : "";
          const prefixHash = prefixStr ? (getDJB2Hash(prefixStr) as u32) : 0;
          code += `  {\n`;
          code += `    let __invId_fwd_${idx}_${cIdx} = graph.model.getProperty<u32>(sourceNodeId, ${srcPropHash} as u32);\n`;
          code += `    let __invOut_fwd_${idx}_${cIdx}: u32 = 0;\n`;
          code += `    if (__invId_fwd_${idx}_${cIdx} != 0) {\n`;
          code += `      if (arena.stringPoolPtr != 0) {\n`;
          if (prefixStr.length > 0) {
            code += `        let __prefBuf_fwd_${idx}_${cIdx} = String.UTF8.encode(${JSON.stringify(prefixStr)});\n`;
            code += `        let __prefId_fwd_${idx}_${cIdx} = stringPool_internUtf8(arena.stringPoolPtr, changetype<usize>(__prefBuf_fwd_${idx}_${cIdx}), __prefBuf_fwd_${idx}_${cIdx}.byteLength as u32);\n`;
            code += `        __invOut_fwd_${idx}_${cIdx} = stringPool_concatRawIds(arena.stringPoolPtr, __prefId_fwd_${idx}_${cIdx}, __invId_fwd_${idx}_${cIdx});\n`;
          } else {
            code += `        __invOut_fwd_${idx}_${cIdx} = __invId_fwd_${idx}_${cIdx};\n`;
          }
          code += `      } else {\n`;
          code += `        __invOut_fwd_${idx}_${cIdx} = __invId_fwd_${idx}_${cIdx} ^ (${prefixHash} as u32);\n`;
          code += `      }\n`;
          code += `    }\n`;
          code += `    graph.model.setProperty<u32>(targetNodeId, ${tgtPropHash} as u32, __invOut_fwd_${idx}_${cIdx});\n`;
          code += `  }\n`;
        } else {
          const srcVarIdent = `__invSrc_fwd_${idx}_${cIdx}`;
          const boundFwdMap = buildBoundVarExprMap(srcBindings, "sourceNodeId", srcProp, srcVarIdent);
          const asFwdExpr = compileAlgebraicExprToAS(String(fwd || ""), srcVarIdent, boundFwdMap);
          code += `  {\n`;
          code += `    let ${srcVarIdent} = graph.model.getProperty<f64>(sourceNodeId, ${srcPropHash} as u32);\n`;
          code += `    let __invTgt_fwd_${idx}_${cIdx}: f64 = ${asFwdExpr};\n`;
          code += `    graph.model.setProperty<f64>(targetNodeId, ${tgtPropHash} as u32, __invTgt_fwd_${idx}_${cIdx});\n`;
          code += `  }\n`;
        }
      } else if (c.kind === "exprMap") {
        const [srcExpr, tgtExpr, dialect] = c.args;
        code += `  // Mathematical expression mapping: ${srcExpr} <-> ${tgtExpr} (${dialect})\n`;
        const srcProp = findBoundProperty(srcBindings, srcExpr, stripVarPrefix(srcExpr));
        const tgtProp = findBoundProperty(tgtBindings, tgtExpr, stripVarPrefix(tgtExpr));
        const srcPropHash = getDJB2Hash(srcProp) as u32;
        const tgtPropHash = getDJB2Hash(tgtProp) as u32;
        code += `  let __exprVal_fwd_${idx}_${cIdx} = graph.model.getProperty<u32>(sourceNodeId, ${srcPropHash} as u32);\n`;
        code += `  if (__exprVal_fwd_${idx}_${cIdx} != 0) {\n`;
        code += `    graph.model.setProperty<u32>(targetNodeId, ${tgtPropHash} as u32, __exprVal_fwd_${idx}_${cIdx});\n`;
        code += `  }\n`;
      } else if (c.kind === "physicalPort") {
        const [acrossVar, flowVar, domain] = c.args;
        code += `  // Physical port balance: domain='${domain}'\n`;
        const srcAcrossProp = findBoundProperty(srcBindings, acrossVar, stripVarPrefix(acrossVar));
        const tgtAcrossProp = findBoundProperty(tgtBindings, acrossVar, stripVarPrefix(acrossVar));
        const srcFlowProp = findBoundProperty(srcBindings, flowVar, stripVarPrefix(flowVar));
        const tgtFlowProp = findBoundProperty(tgtBindings, flowVar, stripVarPrefix(flowVar));
        code += `  let __acrossVal_fwd_${idx}_${cIdx} = graph.model.getProperty<u32>(sourceNodeId, ${getDJB2Hash(srcAcrossProp)} as u32);\n`;
        code += `  if (__acrossVal_fwd_${idx}_${cIdx} != 0) graph.model.setProperty<u32>(targetNodeId, ${getDJB2Hash(tgtAcrossProp)} as u32, __acrossVal_fwd_${idx}_${cIdx});\n`;
        code += `  let __flowVal_fwd_${idx}_${cIdx} = graph.model.getProperty<u32>(sourceNodeId, ${getDJB2Hash(srcFlowProp)} as u32);\n`;
        code += `  if (__flowVal_fwd_${idx}_${cIdx} != 0) graph.model.setProperty<u32>(targetNodeId, ${getDJB2Hash(tgtFlowProp)} as u32, __flowVal_fwd_${idx}_${cIdx});\n`;
      }
    }

    const compConstraint = constraints.find((c) => c.kind === "complement");
    const compFields: string[] = (compConstraint?.args?.[0] as string[] | undefined) || [];

    code += `  // Register bidirectional link in correspondence index\n`;
    code += `  let corrSlot = corr.addLink(sourceNodeId, targetNodeId, ${idx}, CORR_FLAG_SYNCED, 0, parentSlot);\n`;
    if (compFields.length > 0) {
      code += `  // Allocate and store shadow complement fiber via CorrespondenceIndex freelist\n`;
      code += `  let compPtr = corr.allocComplement(${compFields.length * 8});\n`;
      code += `  if (compPtr != 0) {\n`;
      for (let fIdx = 0; fIdx < compFields.length; fIdx++) {
        const fHash = getDJB2Hash(compFields[fIdx]!) as u32;
        code += `    store<u32>((compPtr as usize) + ${fIdx * 8}, ${fHash});\n`;
        code += `    store<u32>((compPtr as usize) + ${fIdx * 8 + 4}, graph.model.getProperty<u32>(sourceNodeId, ${fHash}));\n`;
      }
      code += `    corr.updateComplement(corrSlot, compPtr);\n`;
      code += `  }\n`;
    }
    code += `  return targetNodeId;\n`;
    code += `}\n\n`;

    // Backward transformation
    code += `// --- Rule ${idx}: ${ruleName} (Backward) ---\n`;
    code += `export function tgg_backward_${ruleName}(targetNodeId: u32, corr: CorrespondenceIndex, arena: PolyglotArena, parentSlot: u32 = 0xFFFFFFFF): u32 {\n`;
    code += `  if (targetNodeId == 0) return 0;\n`;
    if (ctxTgtHash !== 0) {
      code += `  // Context precondition: verify parentSlot target node matches '${ctxTgtPat.nodeType}'\n`;
      code += `  if (parentSlot != 0xFFFFFFFF) {\n`;
      code += `    let __ctxTgtNode = corr.getTarget(parentSlot);\n`;
      code += `    if (__ctxTgtNode == 0 || getNodeType(__ctxTgtNode) != (${ctxTgtHash} as u16)) return 0;\n`;
      code += `  }\n`;
    }
    code += `  \n`;
    code += `  let existingSource = corr.findByTarget(targetNodeId);\n`;
    code += `  if (existingSource != 0) return existingSource;\n\n`;

    // Check literal target bindings as preconditions
    for (const [tgtProp, tgtVal] of Object.entries(tgtBindings)) {
      const tgtPropHash = getDJB2Hash(tgtProp) as u32;
      if (typeof tgtVal === "string" && !tgtVal.startsWith("__var_")) {
        code += `  if (graph.model.getProperty<u32>(targetNodeId, ${tgtPropHash} as u32) != ${getDJB2Hash(tgtVal)} as u32) return 0;\n`;
      } else if (typeof tgtVal === "number") {
        code += `  if (graph.model.getProperty<f64>(targetNodeId, ${tgtPropHash} as u32) != ${tgtVal}) return 0;\n`;
      } else if (typeof tgtVal === "boolean") {
        code += `  if (graph.model.getProperty<u32>(targetNodeId, ${tgtPropHash} as u32) != ${tgtVal ? 1 : 0} as u32) return 0;\n`;
      }
    }

    code += `  let sourceNodeId = graph.model.create((${sourceNodeHash} & 0xffff) as u16);\n\n`;

    // Reverse attribute assignments
    for (const [srcProp, srcVal] of Object.entries(srcBindings)) {
      const srcPropHash = getDJB2Hash(srcProp) as u32;
      if (typeof srcVal === "string" && srcVal.startsWith("__var_")) {
        const matchedTgtAttr = Object.keys(tgtBindings).find((k) => tgtBindings[k] === srcVal);
        if (matchedTgtAttr) {
          const tgtPropHash = getDJB2Hash(matchedTgtAttr) as u32;
          const propTy = numericProps.has(srcProp) || numericProps.has(matchedTgtAttr) ? "f64" : "u32";
          code += `  let __val_bwd_${srcProp} = graph.model.getProperty<${propTy}>(targetNodeId, ${tgtPropHash} as u32);\n`;
          code += `  graph.model.setProperty<${propTy}>(sourceNodeId, ${srcPropHash} as u32, __val_bwd_${srcProp});\n`;
        }
      } else if (typeof srcVal === "boolean") {
        code += `  graph.model.setProperty<u32>(sourceNodeId, ${srcPropHash} as u32, ${srcVal ? 1 : 0} as u32);\n`;
      } else if (typeof srcVal === "number") {
        code += `  graph.model.setProperty<f64>(sourceNodeId, ${srcPropHash} as u32, ${srcVal});\n`;
      } else if (typeof srcVal === "string") {
        code += `  graph.model.setProperty<u32>(sourceNodeId, ${srcPropHash} as u32, ${getDJB2Hash(srcVal)} as u32);\n`;
      }
    }

    // Reverse constraint processing
    for (let cIdx = 0; cIdx < constraints.length; cIdx++) {
      const c = constraints[cIdx]!;
      if (c.kind === "eq") {
        const [a, b] = c.args;
        const aName = stripVarPrefix(a);
        const bName = stripVarPrefix(b);
        const srcProp = Object.keys(srcBindings).find(
          (k) => srcBindings[k] === a || k === aName || srcBindings[k] === b || k === bName,
        );
        const tgtProp = Object.keys(tgtBindings).find(
          (k) => tgtBindings[k] === b || k === bName || tgtBindings[k] === a || k === aName,
        );
        if (srcProp && tgtProp) {
          const srcPropHash = getDJB2Hash(srcProp) as u32;
          const tgtPropHash = getDJB2Hash(tgtProp) as u32;
          const propTy = numericProps.has(srcProp) || numericProps.has(tgtProp) ? "f64" : "u32";
          code += `  let __eqVal_bwd_${idx}_${cIdx} = graph.model.getProperty<${propTy}>(targetNodeId, ${tgtPropHash} as u32);\n`;
          if (propTy === "f64") {
            code += `  if (!isNaN(__eqVal_bwd_${idx}_${cIdx})) {\n`;
          } else {
            code += `  if (__eqVal_bwd_${idx}_${cIdx} != 0) {\n`;
          }
          code += `    graph.model.setProperty<${propTy}>(sourceNodeId, ${srcPropHash} as u32, __eqVal_bwd_${idx}_${cIdx});\n`;
          code += `  }\n`;
        }
      } else if (c.kind === "formatUri") {
        const [idVar, prefix, targetVar] = c.args;
        const srcProp = findBoundProperty(srcBindings, idVar, "id");
        const tgtProp = findBoundProperty(tgtBindings, targetVar, "iri");
        const srcPropHash = getDJB2Hash(srcProp) as u32;
        const tgtPropHash = getDJB2Hash(tgtProp) as u32;
        const prefixStr = prefix ? String(prefix) : "";
        const prefixHash = prefixStr ? (getDJB2Hash(prefixStr) as u32) : 0;
        code += `  // Reverse Format URI: strip prefix ${JSON.stringify(prefix)} from ${targetVar} -> ${idVar}\n`;
        code += `  let __uriVal_bwd_${idx}_${cIdx} = graph.model.getProperty<u32>(targetNodeId, ${tgtPropHash} as u32);\n`;
        code += `  let __idVal_bwd_${idx}_${cIdx}: u32 = 0;\n`;
        code += `  if (__uriVal_bwd_${idx}_${cIdx} != 0) {\n`;
        code += `    if (arena.stringPoolPtr != 0) {\n`;
        if (prefixStr.length > 0) {
          code += `      let __prefBuf_bwd_${idx}_${cIdx} = String.UTF8.encode(${JSON.stringify(prefixStr)});\n`;
          code += `      let __prefId_bwd_${idx}_${cIdx} = stringPool_internUtf8(arena.stringPoolPtr, changetype<usize>(__prefBuf_bwd_${idx}_${cIdx}), __prefBuf_bwd_${idx}_${cIdx}.byteLength as u32);\n`;
          code += `      __idVal_bwd_${idx}_${cIdx} = stringPool_stripPrefixId(arena.stringPoolPtr, __uriVal_bwd_${idx}_${cIdx}, __prefId_bwd_${idx}_${cIdx});\n`;
        } else {
          code += `      __idVal_bwd_${idx}_${cIdx} = __uriVal_bwd_${idx}_${cIdx};\n`;
        }
        code += `    } else {\n`;
        code += `      __idVal_bwd_${idx}_${cIdx} = __uriVal_bwd_${idx}_${cIdx} ^ (${prefixHash} as u32);\n`;
        code += `    }\n`;
        code += `  }\n`;
        code += `  graph.model.setProperty<u32>(sourceNodeId, ${srcPropHash} as u32, __idVal_bwd_${idx}_${cIdx});\n`;
      } else if (c.kind === "mapList") {
        const [sourceListVar, targetListVar, mapper] = c.args;
        const srcProp = findBoundProperty(srcBindings, sourceListVar, "items");
        const tgtProp = findBoundProperty(tgtBindings, targetListVar, "items");
        const srcPropHash = getDJB2Hash(srcProp) as u32;
        const tgtPropHash = getDJB2Hash(tgtProp) as u32;
        const mapperRule =
          typeof mapper === "string" && activeRules.some((ar) => ar.ruleName === mapper) ? mapper : null;
        code += `  // Reverse Map List: ${targetListVar} -> ${sourceListVar}\n`;
        code += `  {\n`;
        code += `    let __listVal_bwd_${idx}_${cIdx} = graph.model.getProperty<u32>(targetNodeId, ${tgtPropHash} as u32);\n`;
        code += `    if (__listVal_bwd_${idx}_${cIdx} != 0) {\n`;
        code += `      graph.model.setProperty<u32>(sourceNodeId, ${srcPropHash} as u32, __listVal_bwd_${idx}_${cIdx});\n`;
        code += `    }\n`;
        code += `    let __item_bwd_${idx}_${cIdx} = getNodeFirstChild(targetNodeId);\n`;
        code += `    while (__item_bwd_${idx}_${cIdx} != 0) {\n`;
        if (mapperRule) {
          code += `      let __mapped_bwd_${idx}_${cIdx} = tgg_backward_${mapperRule}(__item_bwd_${idx}_${cIdx}, corr, arena, parentSlot);\n`;
        } else {
          code += `      let __mapped_bwd_${idx}_${cIdx} = tgg_backward_dispatch(getNodeType(__item_bwd_${idx}_${cIdx}) as u32, __item_bwd_${idx}_${cIdx}, corr, arena, 0, parentSlot);\n`;
        }
        code += `      if (__mapped_bwd_${idx}_${cIdx} == 0) {\n`;
        code += `        __mapped_bwd_${idx}_${cIdx} = graph.model.clone(__item_bwd_${idx}_${cIdx}, true);\n`;
        code += `      }\n`;
        code += `      if (__mapped_bwd_${idx}_${cIdx} != 0) {\n`;
        code += `        graph.model.appendChild(sourceNodeId, __mapped_bwd_${idx}_${cIdx});\n`;
        code += `      }\n`;
        code += `      __item_bwd_${idx}_${cIdx} = getNodeNextSibling(__item_bwd_${idx}_${cIdx});\n`;
        code += `    }\n`;
        code += `  }\n`;
      } else if (c.kind === "compute") {
        const [targetVar, queryName, sourceVar] = c.args;
        const srcProp = findBoundProperty(srcBindings, sourceVar, "value");
        const tgtProp = findBoundProperty(tgtBindings, targetVar, "value");
        const srcPropHash = getDJB2Hash(srcProp) as u32;
        const tgtPropHash = getDJB2Hash(tgtProp) as u32;
        code += `  // Reverse Compute: ${sourceVar} <- ${targetVar} ("${queryName}")\n`;
        code += `  {\n`;
        code += `    let __compVal_bwd_${idx}_${cIdx} = graph.model.getProperty<u32>(targetNodeId, ${tgtPropHash} as u32);\n`;
        code += `    if (__compVal_bwd_${idx}_${cIdx} != 0) {\n`;
        code += `      graph.model.setProperty<u32>(sourceNodeId, ${srcPropHash} as u32, __compVal_bwd_${idx}_${cIdx});\n`;
        code += `    }\n`;
        code += `  }\n`;
      } else if (c.kind === "path") {
        const [sourceVar, pathString, targetVar] = c.args;
        const srcProp = findBoundProperty(srcBindings, sourceVar, "source");
        const tgtProp = findBoundProperty(tgtBindings, targetVar, "target");
        const srcPropHash = getDJB2Hash(srcProp) as u32;
        const tgtPropHash = getDJB2Hash(tgtProp) as u32;
        const segments = String(pathString || "")
          .split(/[./]+/)
          .map((s) => s.trim())
          .filter(Boolean);
        code += `  // Reverse Property path: ${targetVar} --[${pathString}]--> ${sourceVar}\n`;
        code += `  {\n`;
        code += `    let __pathVal_bwd_${idx}_${cIdx} = graph.model.getProperty<u32>(targetNodeId, ${tgtPropHash} as u32);\n`;
        code += `    if (__pathVal_bwd_${idx}_${cIdx} != 0) {\n`;
        code += `      graph.model.setProperty<u32>(sourceNodeId, ${srcPropHash} as u32, __pathVal_bwd_${idx}_${cIdx});\n`;
        if (segments.length > 0) {
          const lastSegHash = getDJB2Hash(segments[segments.length - 1]!) as u32;
          code += `      graph.model.setProperty<u32>(sourceNodeId, ${lastSegHash} as u32, __pathVal_bwd_${idx}_${cIdx});\n`;
        }
        code += `    }\n`;
        code += `  }\n`;
      } else if (c.kind === "forEach") {
        const [collectionVar, itemVar, bodyConstraints] = c.args;
        const srcProp = findBoundProperty(srcBindings, collectionVar, "children");
        const tgtProp = findBoundProperty(tgtBindings, collectionVar, srcProp);
        const srcPropHash = getDJB2Hash(srcProp) as u32;
        const tgtPropHash = getDJB2Hash(tgtProp) as u32;
        code += `  // Reverse Multi-amalgamation: forEach ${itemVar} in ${collectionVar}\n`;
        code += `  {\n`;
        code += `    let __collVal_bwd_${idx}_${cIdx} = graph.model.getProperty<u32>(targetNodeId, ${tgtPropHash} as u32);\n`;
        code += `    if (__collVal_bwd_${idx}_${cIdx} != 0) {\n`;
        code += `      graph.model.setProperty<u32>(sourceNodeId, ${srcPropHash} as u32, __collVal_bwd_${idx}_${cIdx});\n`;
        code += `    }\n`;
        code += `    let __child_bwd_${idx}_${cIdx} = getNodeFirstChild(targetNodeId);\n`;
        code += `    while (__child_bwd_${idx}_${cIdx} != 0) {\n`;
        code += `      let __mappedChild_bwd_${idx}_${cIdx} = tgg_backward_dispatch(getNodeType(__child_bwd_${idx}_${cIdx}) as u32, __child_bwd_${idx}_${cIdx}, corr, arena, 0, parentSlot);\n`;
        code += `      if (__mappedChild_bwd_${idx}_${cIdx} == 0) {\n`;
        code += `        __mappedChild_bwd_${idx}_${cIdx} = graph.model.clone(__child_bwd_${idx}_${cIdx}, true);\n`;
        code += `      }\n`;
        if (Array.isArray(bodyConstraints)) {
          for (let bIdx = 0; bIdx < bodyConstraints.length; bIdx++) {
            const bc = bodyConstraints[bIdx];
            if (bc && bc.kind === "eq" && Array.isArray(bc.args)) {
              const bPropA = getDJB2Hash(stripVarPrefix(bc.args[0]) || "value") as u32;
              const bPropB = getDJB2Hash(stripVarPrefix(bc.args[1]) || "value") as u32;
              code += `      let __bVal_bwd_${idx}_${cIdx}_${bIdx} = graph.model.getProperty<u32>(__child_bwd_${idx}_${cIdx}, ${bPropB} as u32);\n`;
              code += `      if (__bVal_bwd_${idx}_${cIdx}_${bIdx} != 0) {\n`;
              code += `        graph.model.setProperty<u32>(__mappedChild_bwd_${idx}_${cIdx}, ${bPropA} as u32, __bVal_bwd_${idx}_${cIdx}_${bIdx});\n`;
              code += `      }\n`;
            }
          }
        }
        code += `      if (__mappedChild_bwd_${idx}_${cIdx} != 0) {\n`;
        code += `        graph.model.appendChild(sourceNodeId, __mappedChild_bwd_${idx}_${cIdx});\n`;
        code += `      }\n`;
        code += `      __child_bwd_${idx}_${cIdx} = getNodeNextSibling(__child_bwd_${idx}_${cIdx});\n`;
        code += `    }\n`;
        code += `  }\n`;
      } else if (c.kind === "invertible") {
        const [fwd, bwd] = c.args;
        const tgtDefaultProp = Object.keys(tgtBindings)[0] || "value";
        const inv = invertExpression(String(fwd || ""), tgtDefaultProp);
        const srcProp = findBoundProperty(srcBindings, inv.sourceVar || Object.keys(srcBindings)[0], "value");
        const tgtProp = findBoundProperty(tgtBindings, inv.targetVar || tgtDefaultProp, "value");
        const srcPropHash = getDJB2Hash(srcProp) as u32;
        const tgtPropHash = getDJB2Hash(tgtProp) as u32;
        const effectiveBwd = bwd ? String(bwd) : inv.invertedExpr || String(fwd || "");
        code += `  // Reverse Invertible constraint: backward='${effectiveBwd}'\n`;
        if (inv.kind === "prefix") {
          const prefixMatch = String(fwd || "")
            .trim()
            .match(/^"([^"]+)"/);
          const prefixStr = prefixMatch ? prefixMatch[1]! : "";
          const prefixHash = prefixStr ? (getDJB2Hash(prefixStr) as u32) : 0;
          code += `  {\n`;
          code += `    let __invOut_bwd_${idx}_${cIdx} = graph.model.getProperty<u32>(targetNodeId, ${tgtPropHash} as u32);\n`;
          code += `    let __invId_bwd_${idx}_${cIdx}: u32 = 0;\n`;
          code += `    if (__invOut_bwd_${idx}_${cIdx} != 0) {\n`;
          code += `      if (arena.stringPoolPtr != 0) {\n`;
          if (prefixStr.length > 0) {
            code += `        let __prefBuf_bwd_${idx}_${cIdx} = String.UTF8.encode(${JSON.stringify(prefixStr)});\n`;
            code += `        let __prefId_bwd_${idx}_${cIdx} = stringPool_internUtf8(arena.stringPoolPtr, changetype<usize>(__prefBuf_bwd_${idx}_${cIdx}), __prefBuf_bwd_${idx}_${cIdx}.byteLength as u32);\n`;
            code += `        __invId_bwd_${idx}_${cIdx} = stringPool_stripPrefixId(arena.stringPoolPtr, __invOut_bwd_${idx}_${cIdx}, __prefId_bwd_${idx}_${cIdx});\n`;
          } else {
            code += `        __invId_bwd_${idx}_${cIdx} = __invOut_bwd_${idx}_${cIdx};\n`;
          }
          code += `      } else {\n`;
          code += `        __invId_bwd_${idx}_${cIdx} = __invOut_bwd_${idx}_${cIdx} ^ (${prefixHash} as u32);\n`;
          code += `      }\n`;
          code += `    }\n`;
          code += `    graph.model.setProperty<u32>(sourceNodeId, ${srcPropHash} as u32, __invId_bwd_${idx}_${cIdx});\n`;
          code += `  }\n`;
        } else {
          const tgtVarIdent = `__invTgt_bwd_${idx}_${cIdx}`;
          const boundBwdMap = buildBoundVarExprMap(tgtBindings, "targetNodeId", tgtProp, tgtVarIdent);
          const asBwdExpr = compileAlgebraicExprToAS(effectiveBwd, tgtVarIdent, boundBwdMap);
          code += `  {\n`;
          code += `    let ${tgtVarIdent} = graph.model.getProperty<f64>(targetNodeId, ${tgtPropHash} as u32);\n`;
          code += `    let __invSrc_bwd_${idx}_${cIdx}: f64 = ${asBwdExpr};\n`;
          code += `    graph.model.setProperty<f64>(sourceNodeId, ${srcPropHash} as u32, __invSrc_bwd_${idx}_${cIdx});\n`;
          code += `  }\n`;
        }
      } else if (c.kind === "exprMap") {
        const [srcExpr, tgtExpr, _dialect] = c.args;
        const srcProp = findBoundProperty(srcBindings, srcExpr, stripVarPrefix(srcExpr));
        const tgtProp = findBoundProperty(tgtBindings, tgtExpr, stripVarPrefix(tgtExpr));
        const srcPropHash = getDJB2Hash(srcProp) as u32;
        const tgtPropHash = getDJB2Hash(tgtProp) as u32;
        code += `  let __exprVal_bwd_${idx}_${cIdx} = graph.model.getProperty<u32>(targetNodeId, ${tgtPropHash} as u32);\n`;
        code += `  if (__exprVal_bwd_${idx}_${cIdx} != 0) {\n`;
        code += `    graph.model.setProperty<u32>(sourceNodeId, ${srcPropHash} as u32, __exprVal_bwd_${idx}_${cIdx});\n`;
        code += `  }\n`;
      } else if (c.kind === "physicalPort") {
        const [acrossVar, flowVar] = c.args;
        const srcAcrossProp = findBoundProperty(srcBindings, acrossVar, stripVarPrefix(acrossVar));
        const tgtAcrossProp = findBoundProperty(tgtBindings, acrossVar, stripVarPrefix(acrossVar));
        const srcFlowProp = findBoundProperty(srcBindings, flowVar, stripVarPrefix(flowVar));
        const tgtFlowProp = findBoundProperty(tgtBindings, flowVar, stripVarPrefix(flowVar));
        code += `  let __acrossVal_bwd_${idx}_${cIdx} = graph.model.getProperty<u32>(targetNodeId, ${getDJB2Hash(tgtAcrossProp)} as u32);\n`;
        code += `  if (__acrossVal_bwd_${idx}_${cIdx} != 0) graph.model.setProperty<u32>(sourceNodeId, ${getDJB2Hash(srcAcrossProp)} as u32, __acrossVal_bwd_${idx}_${cIdx});\n`;
        code += `  let __flowVal_bwd_${idx}_${cIdx} = graph.model.getProperty<u32>(targetNodeId, ${getDJB2Hash(tgtFlowProp)} as u32);\n`;
        code += `  if (__flowVal_bwd_${idx}_${cIdx} != 0) graph.model.setProperty<u32>(sourceNodeId, ${getDJB2Hash(srcFlowProp)} as u32, __flowVal_bwd_${idx}_${cIdx});\n`;
      } else if (c.kind === "typeMap") {
        const [sourceVar, targetVar, mapKey] = c.args;
        const srcProp = findBoundProperty(srcBindings, sourceVar, "type");
        const tgtProp = findBoundProperty(tgtBindings, targetVar, "type");
        const srcPropHash = getDJB2Hash(srcProp) as u32;
        const tgtPropHash = getDJB2Hash(tgtProp) as u32;
        const mapObj: Record<string, string> | undefined =
          typeof mapKey === "string"
            ? _typeMaps[mapKey]
            : typeof mapKey === "object" && mapKey !== null
              ? (mapKey as Record<string, string>)
              : undefined;
        code += `  let __tgtType_bwd_${idx}_${cIdx} = graph.model.getProperty<u32>(targetNodeId, ${tgtPropHash} as u32);\n`;
        code += `  let __mappedType_bwd_${idx}_${cIdx} = __tgtType_bwd_${idx}_${cIdx};\n`;
        if (mapObj) {
          for (const [k, v] of Object.entries(mapObj)) {
            code += `  if (__tgtType_bwd_${idx}_${cIdx} == ${getDJB2Hash(String(v))} as u32) __mappedType_bwd_${idx}_${cIdx} = ${getDJB2Hash(k)} as u32;\n`;
          }
        }
        code += `  graph.model.setProperty<u32>(sourceNodeId, ${srcPropHash} as u32, __mappedType_bwd_${idx}_${cIdx});\n`;
      }
    }

    if (compFields.length > 0) {
      code += `  // Read preserved shadow complement fiber before updating correspondence link\n`;
      code += `  let __existingCompPtr: u32 = 0;\n`;
      code += `  let targetSlotPlusOne = corr.targetToSlot.get(targetNodeId as u64);\n`;
      code += `  if (targetSlotPlusOne != 0) {\n`;
      code += `    __existingCompPtr = corr.getComplement((targetSlotPlusOne - 1) as u32);\n`;
      code += `  }\n`;
    }
    code += `  let corrSlot = corr.addLink(sourceNodeId, targetNodeId, ${idx}, CORR_FLAG_SYNCED, 0, parentSlot);\n`;
    if (compFields.length > 0) {
      code += `  if (__existingCompPtr != 0) {\n`;
      code += `    corr.setComplement(corrSlot, __existingCompPtr);\n`;
      for (let fIdx = 0; fIdx < compFields.length; fIdx++) {
        code += `    let compHash_${fIdx} = load<u32>((__existingCompPtr as usize) + ${fIdx * 8});\n`;
        code += `    let compVal_${fIdx} = load<u32>((__existingCompPtr as usize) + ${fIdx * 8 + 4});\n`;
        code += `    graph.model.setProperty<u32>(sourceNodeId, compHash_${fIdx}, compVal_${fIdx});\n`;
      }
      code += `  }\n`;
    }
    code += `  return sourceNodeId;\n`;
    code += `}\n\n`;

    // Retraction (DBSP negative delta)
    code += `// --- Rule ${idx}: ${ruleName} (Retract) ---\n`;
    code += `export function tgg_retract_${ruleName}(sourceNodeId: u32, corr: CorrespondenceIndex, arena: PolyglotArena): u32 {\n`;
    code += `  if (sourceNodeId == 0) return 0;\n`;
    code += `  let targetNodeId = corr.retractBySource(sourceNodeId);\n`;
    code += `  return targetNodeId;\n`;
    code += `}\n\n`;

    // Determine reconciliation properties for this rule
    const recPhysConstraint = constraints.find((c) => c.kind === "reconcilePhysics");
    const recConstraint = constraints.find((c) => c.kind === "reconcile");
    const activeRecArgs = recPhysConstraint?.args || recConstraint?.args;
    const defaultSrcPropName = Object.keys(srcBindings)[0] || "value";
    const defaultTgtPropName = Object.keys(tgtBindings)[0] || "value";
    const recSrcPropName = activeRecArgs
      ? findBoundProperty(srcBindings, activeRecArgs[0], defaultSrcPropName)
      : defaultSrcPropName;
    const recTgtPropName = activeRecArgs
      ? findBoundProperty(tgtBindings, activeRecArgs[1], defaultTgtPropName)
      : defaultTgtPropName;
    const recSrcPropHash = getDJB2Hash(recSrcPropName) as u32;
    const recTgtPropHash = getDJB2Hash(recTgtPropName) as u32;
    const physBounds = (recPhysConstraint?.args?.[2] as { min?: number; max?: number } | undefined) || {
      min: 0,
      max: 1000,
    };
    const physMinStr = formatFloatLiteral(physBounds.min ?? 0);
    const physMaxStr = formatFloatLiteral(physBounds.max ?? 1000);

    const rawStrategy = typeof recConstraint?.args?.[2] === "string" ? recConstraint.args[2] : undefined;
    const strategyCode =
      rawStrategy === "source-wins"
        ? 1
        : rawStrategy === "target-wins"
          ? 2
          : rawStrategy === "narrower-range"
            ? 3
            : rawStrategy === "physics-simplex"
              ? 4
              : undefined;

    ruleReconcileMeta.push({
      srcPropHash: recSrcPropHash,
      tgtPropHash: recTgtPropHash,
      hasPhysBounds: Boolean(recPhysConstraint),
      minStr: physMinStr,
      maxStr: physMaxStr,
      strategyCode,
    });

    // Incremental propagation (direction: 0 = forward source->target, 1 = backward target->source)
    code += `// --- Rule ${idx}: ${ruleName} (Incremental Propagate) ---\n`;
    code += `export function tgg_propagate_${ruleName}(slot: u32, corr: CorrespondenceIndex, stringPoolPtr: usize = 0, direction: u32 = 0): void {\n`;
    code += `  let sourceNodeId = corr.getSource(slot);\n`;
    code += `  let targetNodeId = corr.getTarget(slot);\n`;
    code += `  if (sourceNodeId == 0 || targetNodeId == 0) return;\n`;
    code += `  \n`;
    code += `  // If slot is marked removed, do not propagate further\n`;
    code += `  if (corr.isRemoved(slot)) return;\n`;
    code += `  \n`;
    code += `  // If slot is conflicted, attempt reconciliation before propagating\n`;
    code += `  if (corr.isConflicted(slot)) {\n`;
    if (recPhysConstraint) {
      code += `    let __srcVal = graph.model.getProperty<f64>(sourceNodeId, ${recSrcPropHash} as u32);\n`;
      code += `    let __tgtVal = graph.model.getProperty<f64>(targetNodeId, ${recTgtPropHash} as u32);\n`;
      code += `    let __recVal = tgg_reconcile_physics_simplex(slot, __srcVal, __tgtVal, ${physMinStr}, ${physMaxStr}, corr);\n`;
      code += `    if (corr.isConflicted(slot)) return;\n`;
      code += `    graph.model.setProperty<f64>(sourceNodeId, ${recSrcPropHash} as u32, __recVal);\n`;
      code += `    graph.model.setProperty<f64>(targetNodeId, ${recTgtPropHash} as u32, __recVal);\n`;
    } else if (recConstraint) {
      const strat = recConstraint.args[2] || "smt-simplex";
      const stratNum =
        strat === "source-wins"
          ? 1
          : strat === "target-wins"
            ? 2
            : strat === "prefer-narrower-range"
              ? 3
              : strat === "physics-simplex"
                ? 4
                : 0;
      code += `    let __srcVal = graph.model.getProperty<f64>(sourceNodeId, ${recSrcPropHash} as u32);\n`;
      code += `    let __tgtVal = graph.model.getProperty<f64>(targetNodeId, ${recTgtPropHash} as u32);\n`;
      code += `    let __recVal = tgg_reconcile_scalar(slot, __srcVal, __tgtVal, ${stratNum}, corr);\n`;
      code += `    if (corr.isConflicted(slot)) return;\n`;
      code += `    graph.model.setProperty<f64>(sourceNodeId, ${recSrcPropHash} as u32, __recVal);\n`;
      code += `    graph.model.setProperty<f64>(targetNodeId, ${recTgtPropHash} as u32, __recVal);\n`;
    } else {
      code += `    return;\n`;
    }
    code += `  } else if (direction == 1) {\n`;
    // Backward propagation: targetNodeId -> sourceNodeId
    for (const [srcProp, srcVal] of Object.entries(srcBindings)) {
      const srcPropHash = getDJB2Hash(srcProp) as u32;
      if (typeof srcVal === "string" && srcVal.startsWith("__var_")) {
        const matchedTgtAttr = Object.keys(tgtBindings).find((k) => tgtBindings[k] === srcVal);
        if (matchedTgtAttr) {
          const tgtPropHash = getDJB2Hash(matchedTgtAttr) as u32;
          const propTy = numericProps.has(srcProp) || numericProps.has(matchedTgtAttr) ? "f64" : "u32";
          code += `    let __prop_bwd_${srcProp} = graph.model.getProperty<${propTy}>(targetNodeId, ${tgtPropHash} as u32);\n`;
          code += `    graph.model.setProperty<${propTy}>(sourceNodeId, ${srcPropHash} as u32, __prop_bwd_${srcProp});\n`;
        }
      }
    }
    for (let cIdx = 0; cIdx < constraints.length; cIdx++) {
      const c = constraints[cIdx]!;
      if (c.kind === "eq") {
        const [a, b] = c.args;
        const aName = stripVarPrefix(a);
        const bName = stripVarPrefix(b);
        const srcProp = Object.keys(srcBindings).find(
          (k) => srcBindings[k] === a || k === aName || srcBindings[k] === b || k === bName,
        );
        const tgtProp = Object.keys(tgtBindings).find(
          (k) => tgtBindings[k] === b || k === bName || tgtBindings[k] === a || k === aName,
        );
        if (srcProp && tgtProp) {
          const srcPropHash = getDJB2Hash(srcProp) as u32;
          const tgtPropHash = getDJB2Hash(tgtProp) as u32;
          const propTy = numericProps.has(srcProp) || numericProps.has(tgtProp) ? "f64" : "u32";
          code += `    let __eqVal_bprop_${idx}_${cIdx} = graph.model.getProperty<${propTy}>(targetNodeId, ${tgtPropHash} as u32);\n`;
          if (propTy === "f64") {
            code += `    if (!isNaN(__eqVal_bprop_${idx}_${cIdx})) {\n`;
          } else {
            code += `    if (__eqVal_bprop_${idx}_${cIdx} != 0) {\n`;
          }
          code += `      graph.model.setProperty<${propTy}>(sourceNodeId, ${srcPropHash} as u32, __eqVal_bprop_${idx}_${cIdx});\n`;
          code += `    }\n`;
        }
      } else if (c.kind === "invertible") {
        const [fwd, bwd] = c.args;
        const tgtDefaultProp = Object.keys(tgtBindings)[0] || "value";
        const inv = invertExpression(String(fwd || ""), tgtDefaultProp);
        const srcProp = findBoundProperty(srcBindings, inv.sourceVar || Object.keys(srcBindings)[0], "value");
        const tgtProp = findBoundProperty(tgtBindings, inv.targetVar || tgtDefaultProp, "value");
        const srcPropHash = getDJB2Hash(srcProp) as u32;
        const tgtPropHash = getDJB2Hash(tgtProp) as u32;
        const bwdExprRaw = bwd ? String(bwd) : inv.invertedExpr;
        if (bwdExprRaw && inv.kind !== "prefix") {
          const bwdBoundMap = buildBoundVarExprMap(
            tgtBindings,
            "targetNodeId",
            tgtProp,
            `__invTgt_bprop_${idx}_${cIdx}`,
          );
          const asExpr = compileAlgebraicExprToAS(bwdExprRaw, `__invTgt_bprop_${idx}_${cIdx}`, bwdBoundMap);
          code += `    let __invTgt_bprop_${idx}_${cIdx} = graph.model.getProperty<f64>(targetNodeId, ${tgtPropHash} as u32);\n`;
          code += `    if (!isNaN(__invTgt_bprop_${idx}_${cIdx})) {\n`;
          code += `      let __invSrc_bprop_${idx}_${cIdx}: f64 = ${asExpr};\n`;
          code += `      graph.model.setProperty<f64>(sourceNodeId, ${srcPropHash} as u32, __invSrc_bprop_${idx}_${cIdx});\n`;
          code += `    }\n`;
        }
      }
    }
    code += `  } else {\n`;
    // Synchronize stale attributes and constraints from sourceNodeId -> targetNodeId
    for (const [tgtProp, tgtVal] of Object.entries(tgtBindings)) {
      const tgtPropHash = getDJB2Hash(tgtProp) as u32;
      if (typeof tgtVal === "string" && tgtVal.startsWith("__var_")) {
        const matchedSrcAttr = Object.keys(srcBindings).find((k) => srcBindings[k] === tgtVal);
        if (matchedSrcAttr) {
          const srcPropHash = getDJB2Hash(matchedSrcAttr) as u32;
          const propTy = numericProps.has(tgtProp) || numericProps.has(matchedSrcAttr) ? "f64" : "u32";
          code += `    let __prop_val_${tgtProp} = graph.model.getProperty<${propTy}>(sourceNodeId, ${srcPropHash} as u32);\n`;
          code += `    graph.model.setProperty<${propTy}>(targetNodeId, ${tgtPropHash} as u32, __prop_val_${tgtProp});\n`;
        }
      }
    }
    for (let cIdx = 0; cIdx < constraints.length; cIdx++) {
      const c = constraints[cIdx]!;
      if (c.kind === "eq") {
        const [a, b] = c.args;
        const aName = stripVarPrefix(a);
        const bName = stripVarPrefix(b);
        const srcProp = Object.keys(srcBindings).find(
          (k) => srcBindings[k] === a || k === aName || srcBindings[k] === b || k === bName,
        );
        const tgtProp = Object.keys(tgtBindings).find(
          (k) => tgtBindings[k] === b || k === bName || tgtBindings[k] === a || k === aName,
        );
        if (srcProp && tgtProp) {
          const srcPropHash = getDJB2Hash(srcProp) as u32;
          const tgtPropHash = getDJB2Hash(tgtProp) as u32;
          const propTy = numericProps.has(srcProp) || numericProps.has(tgtProp) ? "f64" : "u32";
          code += `    let __eqVal_prop_${idx}_${cIdx} = graph.model.getProperty<${propTy}>(sourceNodeId, ${srcPropHash} as u32);\n`;
          if (propTy === "f64") {
            code += `    if (!isNaN(__eqVal_prop_${idx}_${cIdx})) {\n`;
          } else {
            code += `    if (__eqVal_prop_${idx}_${cIdx} != 0) {\n`;
          }
          code += `      graph.model.setProperty<${propTy}>(targetNodeId, ${tgtPropHash} as u32, __eqVal_prop_${idx}_${cIdx});\n`;
          code += `    }\n`;
        }
      } else if (c.kind === "typeMap") {
        const [sourceVar, targetVar, mapKey] = c.args;
        const srcProp = findBoundProperty(srcBindings, sourceVar, "type");
        const tgtProp = findBoundProperty(tgtBindings, targetVar, "type");
        const srcPropHash = getDJB2Hash(srcProp) as u32;
        const tgtPropHash = getDJB2Hash(tgtProp) as u32;
        const mapObj: Record<string, string> | undefined =
          typeof mapKey === "string"
            ? _typeMaps[mapKey]
            : typeof mapKey === "object" && mapKey !== null
              ? (mapKey as Record<string, string>)
              : undefined;
        code += `    let __srcType_prop_${idx}_${cIdx} = graph.model.getProperty<u32>(sourceNodeId, ${srcPropHash} as u32);\n`;
        code += `    let __mappedType_prop_${idx}_${cIdx} = __srcType_prop_${idx}_${cIdx};\n`;
        if (mapObj) {
          for (const [k, v] of Object.entries(mapObj)) {
            code += `    if (__srcType_prop_${idx}_${cIdx} == ${getDJB2Hash(k)} as u32) __mappedType_prop_${idx}_${cIdx} = ${getDJB2Hash(String(v))} as u32;\n`;
          }
        }
        code += `    graph.model.setProperty<u32>(targetNodeId, ${tgtPropHash} as u32, __mappedType_prop_${idx}_${cIdx});\n`;
      } else if (c.kind === "formatUri") {
        const [idVar, prefix, targetVar] = c.args;
        const srcProp = findBoundProperty(srcBindings, idVar, "id");
        const tgtProp = findBoundProperty(tgtBindings, targetVar, "iri");
        const srcPropHash = getDJB2Hash(srcProp) as u32;
        const tgtPropHash = getDJB2Hash(tgtProp) as u32;
        const prefixStr = prefix ? String(prefix) : "";
        const prefixHash = prefixStr ? (getDJB2Hash(prefixStr) as u32) : 0;
        code += `    let __idVal_prop_${idx}_${cIdx} = graph.model.getProperty<u32>(sourceNodeId, ${srcPropHash} as u32);\n`;
        code += `    let __uriVal_prop_${idx}_${cIdx}: u32 = 0;\n`;
        code += `    if (__idVal_prop_${idx}_${cIdx} != 0) {\n`;
        code += `      if (stringPoolPtr != 0) {\n`;
        if (prefixStr.length > 0) {
          code += `        let __prefBuf_prop_${idx}_${cIdx} = String.UTF8.encode(${JSON.stringify(prefixStr)});\n`;
          code += `        let __prefId_prop_${idx}_${cIdx} = stringPool_internUtf8(stringPoolPtr, changetype<usize>(__prefBuf_prop_${idx}_${cIdx}), __prefBuf_prop_${idx}_${cIdx}.byteLength as u32);\n`;
          code += `        __uriVal_prop_${idx}_${cIdx} = stringPool_concatRawIds(stringPoolPtr, __prefId_prop_${idx}_${cIdx}, __idVal_prop_${idx}_${cIdx});\n`;
        } else {
          code += `        __uriVal_prop_${idx}_${cIdx} = __idVal_prop_${idx}_${cIdx};\n`;
        }
        code += `      } else {\n`;
        code += `        __uriVal_prop_${idx}_${cIdx} = __idVal_prop_${idx}_${cIdx} ^ (${prefixHash} as u32);\n`;
        code += `      }\n`;
        code += `    }\n`;
        code += `    graph.model.setProperty<u32>(targetNodeId, ${tgtPropHash} as u32, __uriVal_prop_${idx}_${cIdx});\n`;
      } else if (c.kind === "compute") {
        const [targetVar, queryName, sourceVar] = c.args;
        const srcProp = findBoundProperty(srcBindings, sourceVar, "value");
        const tgtProp = findBoundProperty(tgtBindings, targetVar, "value");
        const srcPropHash = getDJB2Hash(srcProp) as u32;
        const tgtPropHash = getDJB2Hash(tgtProp) as u32;
        const queryHash = getDJB2Hash(String(queryName || "compute")) as u32;
        code += `    let __compVal_prop_${idx}_${cIdx} = graph.model.compute(sourceNodeId, ${queryHash} as u32);\n`;
        code += `    if (__compVal_prop_${idx}_${cIdx} == 0) {\n`;
        code += `      __compVal_prop_${idx}_${cIdx} = graph.model.getProperty<u32>(sourceNodeId, ${srcPropHash} as u32);\n`;
        code += `    }\n`;
        code += `    graph.model.setProperty<u32>(targetNodeId, ${tgtPropHash} as u32, __compVal_prop_${idx}_${cIdx});\n`;
      } else if (c.kind === "invertible") {
        const [fwd] = c.args;
        const tgtDefaultProp = Object.keys(tgtBindings)[0] || "value";
        const inv = invertExpression(String(fwd || ""), tgtDefaultProp);
        const srcProp = findBoundProperty(srcBindings, inv.sourceVar || Object.keys(srcBindings)[0], "value");
        const tgtProp = findBoundProperty(tgtBindings, inv.targetVar || tgtDefaultProp, "value");
        const srcPropHash = getDJB2Hash(srcProp) as u32;
        const tgtPropHash = getDJB2Hash(tgtProp) as u32;
        if (inv.kind === "prefix") {
          const prefixMatch = String(fwd || "")
            .trim()
            .match(/^"([^"]+)"/);
          const prefixStr = prefixMatch ? prefixMatch[1]! : "";
          const prefixHash = prefixStr ? (getDJB2Hash(prefixStr) as u32) : 0;
          code += `    let __invId_prop_${idx}_${cIdx} = graph.model.getProperty<u32>(sourceNodeId, ${srcPropHash} as u32);\n`;
          code += `    let __invOut_prop_${idx}_${cIdx}: u32 = 0;\n`;
          code += `    if (__invId_prop_${idx}_${cIdx} != 0) {\n`;
          code += `      if (stringPoolPtr != 0) {\n`;
          if (prefixStr.length > 0) {
            code += `        let __prefBuf_iprop_${idx}_${cIdx} = String.UTF8.encode(${JSON.stringify(prefixStr)});\n`;
            code += `        let __prefId_iprop_${idx}_${cIdx} = stringPool_internUtf8(stringPoolPtr, changetype<usize>(__prefBuf_iprop_${idx}_${cIdx}), __prefBuf_iprop_${idx}_${cIdx}.byteLength as u32);\n`;
            code += `        __invOut_prop_${idx}_${cIdx} = stringPool_concatRawIds(stringPoolPtr, __prefId_iprop_${idx}_${cIdx}, __invId_prop_${idx}_${cIdx});\n`;
          } else {
            code += `        __invOut_prop_${idx}_${cIdx} = __invId_prop_${idx}_${cIdx};\n`;
          }
          code += `      } else {\n`;
          code += `        __invOut_prop_${idx}_${cIdx} = __invId_prop_${idx}_${cIdx} ^ (${prefixHash} as u32);\n`;
          code += `      }\n`;
          code += `    }\n`;
          code += `    graph.model.setProperty<u32>(targetNodeId, ${tgtPropHash} as u32, __invOut_prop_${idx}_${cIdx});\n`;
        } else {
          const srcVarIdent = `__invSrc_prop_${idx}_${cIdx}`;
          const boundPropMap = buildBoundVarExprMap(srcBindings, "sourceNodeId", srcProp, srcVarIdent);
          const asFwdExpr = compileAlgebraicExprToAS(String(fwd || ""), srcVarIdent, boundPropMap);
          code += `    let ${srcVarIdent} = graph.model.getProperty<f64>(sourceNodeId, ${srcPropHash} as u32);\n`;
          code += `    let __invTgt_prop_${idx}_${cIdx}: f64 = ${asFwdExpr};\n`;
          code += `    graph.model.setProperty<f64>(targetNodeId, ${tgtPropHash} as u32, __invTgt_prop_${idx}_${cIdx});\n`;
        }
      }
    }
    code += `  }\n`;
    code += `  \n`;
    code += `  // Reset STALE flag without overwriting complement/thread/parent metadata\n`;
    code += `  corr.clearStale(slot);\n`;
    code += `}\n\n`;
  }

  // Generate Master Dispatchers
  code += `// ============================================================================\n`;
  code += `// TGG Dispatch Tables (Language-Scoped & Collision-Free)\n`;
  code += `// ============================================================================\n\n`;

  // Group by sourceNodeHash
  // Group by 16-bit collision-free sourceNodeHash (matches u16 stored by graph.model.create / getNodeType)
  const rulesBySourceHash = new Map<number, typeof activeRules>();
  for (const r of activeRules) {
    const key16 = r.sourceNodeHash & 0xffff;
    if (!rulesBySourceHash.has(key16)) {
      rulesBySourceHash.set(key16, []);
    }
    rulesBySourceHash.get(key16)!.push(r);
  }

  code += `export function tgg_forward_dispatch(sourceNodeTypeHash: u32, sourceNodeId: u32, corr: CorrespondenceIndex, arena: PolyglotArena, targetLangId: u16 = 0, parentSlot: u32 = 0xFFFFFFFF): u32 {\n`;
  code += `  switch (sourceNodeTypeHash & 0xffff) {\n`;
  for (const [srcHash, group] of rulesBySourceHash.entries()) {
    group.sort((a, b) => b.priority - a.priority);
    code += `    case ${srcHash}: {\n`;
    if (group.length === 1) {
      const r = group[0]!;
      if (r.targetLang) {
        const langId = getDJB2Hash(r.targetLang) & 0xffff;
        code += `      if (targetLangId == 0 || targetLangId == ${langId}) {\n`;
        code += `        return tgg_forward_${r.ruleName}(sourceNodeId, corr, arena, parentSlot);\n`;
        code += `      }\n`;
        code += `      return 0;\n`;
      } else {
        code += `      return tgg_forward_${r.ruleName}(sourceNodeId, corr, arena, parentSlot);\n`;
      }
    } else {
      for (const r of group) {
        if (r.targetLang) {
          const langId = getDJB2Hash(r.targetLang) & 0xffff;
          code += `      if (targetLangId == 0 || targetLangId == ${langId}) {\n`;
          code += `        let res_${r.rIdx} = tgg_forward_${r.ruleName}(sourceNodeId, corr, arena, parentSlot);\n`;
          code += `        if (res_${r.rIdx} != 0) return res_${r.rIdx};\n`;
          code += `      }\n`;
        } else {
          code += `      {\n`;
          code += `        let res_${r.rIdx} = tgg_forward_${r.ruleName}(sourceNodeId, corr, arena, parentSlot);\n`;
          code += `        if (res_${r.rIdx} != 0) return res_${r.rIdx};\n`;
          code += `      }\n`;
        }
      }
      code += `      return 0;\n`;
    }
    code += `    }\n`;
  }
  code += `    default: return 0;\n`;
  code += `  }\n`;
  code += `}\n\n`;

  // Group by 16-bit collision-free targetNodeHash
  const rulesByTargetHash = new Map<number, typeof activeRules>();
  for (const r of activeRules) {
    const key16 = r.targetNodeHash & 0xffff;
    if (!rulesByTargetHash.has(key16)) {
      rulesByTargetHash.set(key16, []);
    }
    rulesByTargetHash.get(key16)!.push(r);
  }

  code += `export function tgg_backward_dispatch(targetNodeTypeHash: u32, targetNodeId: u32, corr: CorrespondenceIndex, arena: PolyglotArena, sourceLangId: u16 = 0, parentSlot: u32 = 0xFFFFFFFF): u32 {\n`;
  code += `  switch (targetNodeTypeHash & 0xffff) {\n`;
  for (const [tgtHash, group] of rulesByTargetHash.entries()) {
    group.sort((a, b) => b.priority - a.priority);
    code += `    case ${tgtHash}: {\n`;
    if (group.length === 1) {
      const r = group[0]!;
      if (r.sourceLang) {
        const langId = getDJB2Hash(r.sourceLang) & 0xffff;
        code += `      if (sourceLangId == 0 || sourceLangId == ${langId}) {\n`;
        code += `        return tgg_backward_${r.ruleName}(targetNodeId, corr, arena, parentSlot);\n`;
        code += `      }\n`;
        code += `      return 0;\n`;
      } else {
        code += `      return tgg_backward_${r.ruleName}(targetNodeId, corr, arena, parentSlot);\n`;
      }
    } else {
      for (const r of group) {
        if (r.sourceLang) {
          const langId = getDJB2Hash(r.sourceLang) & 0xffff;
          code += `      if (sourceLangId == 0 || sourceLangId == ${langId}) {\n`;
          code += `        let res_bwd_${r.rIdx} = tgg_backward_${r.ruleName}(targetNodeId, corr, arena, parentSlot);\n`;
          code += `        if (res_bwd_${r.rIdx} != 0) return res_bwd_${r.rIdx};\n`;
          code += `      }\n`;
        } else {
          code += `      {\n`;
          code += `        let res_bwd_${r.rIdx} = tgg_backward_${r.ruleName}(targetNodeId, corr, arena, parentSlot);\n`;
          code += `        if (res_bwd_${r.rIdx} != 0) return res_bwd_${r.rIdx};\n`;
          code += `      }\n`;
        }
      }
      code += `      return 0;\n`;
    }
    code += `    }\n`;
  }
  code += `    default: return 0;\n`;
  code += `  }\n`;
  code += `}\n\n`;

  code += `export function tgg_retract_dispatch(sourceNodeTypeHash: u32, sourceNodeId: u32, corr: CorrespondenceIndex, arena: PolyglotArena): u32 {\n`;
  code += `  switch (sourceNodeTypeHash & 0xffff) {\n`;
  for (const [srcHash, group] of rulesBySourceHash.entries()) {
    if (group.length === 1) {
      code += `    case ${srcHash}: return tgg_retract_${group[0]!.ruleName}(sourceNodeId, corr, arena);\n`;
    } else {
      code += `    case ${srcHash}: {\n`;
      code += `      let retracted: u32 = 0;\n`;
      for (const r of group) {
        code += `      retracted += tgg_retract_${r.ruleName}(sourceNodeId, corr, arena);\n`;
      }
      code += `      return retracted;\n`;
      code += `    }\n`;
    }
  }
  code += `    default: return 0;\n`;
  code += `  }\n`;
  code += `}\n\n`;

  code += `export function tgg_propagate_all_stale(corr: CorrespondenceIndex, stringPoolPtr: usize = 0, direction: u32 = 0): u32 {\n`;
  code += `  let updatedCount: u32 = 0;\n`;
  code += `  let qCount = corr.getStaleQueueCount();\n`;
  code += `  if (qCount > 0) {\n`;
  code += `    for (let qi: u32 = 0; qi < qCount; qi++) {\n`;
  code += `      let slot = corr.getStaleQueueSlot(qi);\n`;
  code += `      if (slot < corr.count && corr.isStale(slot) && !corr.isRemoved(slot)) {\n`;
  code += `        let ruleId = corr.getRule(slot);\n`;
  code += `        switch (ruleId) {\n`;
  for (let rIdx = 0; rIdx < activeRules.length; rIdx++) {
    const ruleName = activeRules[rIdx]!.ruleName;
    code += `          case ${rIdx}: tgg_propagate_${ruleName}(slot, corr, stringPoolPtr, direction); updatedCount++; break;\n`;
  }
  code += `          default: break;\n`;
  code += `        }\n`;
  code += `      }\n`;
  code += `    }\n`;
  code += `    corr.clearStaleQueue();\n`;
  code += `    return updatedCount;\n`;
  code += `  }\n`;
  code += `  for (let slot: u32 = 0; slot < corr.count; slot++) {\n`;
  code += `    if (corr.isStale(slot) && !corr.isRemoved(slot)) {\n`;
  code += `      let ruleId = corr.getRule(slot);\n`;
  code += `      switch (ruleId) {\n`;
  for (let rIdx = 0; rIdx < activeRules.length; rIdx++) {
    const ruleName = activeRules[rIdx]!.ruleName;
    code += `        case ${rIdx}: tgg_propagate_${ruleName}(slot, corr, stringPoolPtr, direction); updatedCount++; break;\n`;
  }
  code += `        default: break;\n`;
  code += `      }\n`;
  code += `    }\n`;
  code += `  }\n`;
  code += `  return updatedCount;\n`;
  code += `}\n\n`;

  const fallbackPropHash = getDJB2Hash("value") as u32;
  code += `export function tgg_reconcile_all_conflicts(corr: CorrespondenceIndex, strategy: u32 = 0): u32 {\n`;
  code += `  let resolvedCount: u32 = 0;\n`;
  code += `  for (let slot: u32 = 0; slot < corr.count; slot++) {\n`;
  code += `    if (corr.isConflicted(slot) && !corr.isRemoved(slot)) {\n`;
  code += `      let sourceNodeId = corr.getSource(slot);\n`;
  code += `      let targetNodeId = corr.getTarget(slot);\n`;
  code += `      let ruleId = corr.getRule(slot);\n`;
  code += `      let srcPropHash: u32 = ${fallbackPropHash} as u32;\n`;
  code += `      let tgtPropHash: u32 = ${fallbackPropHash} as u32;\n`;
  code += `      let hasPhysBounds: boolean = false;\n`;
  code += `      let physMin: f64 = -1e308;\n`;
  code += `      let physMax: f64 = 1e308;\n`;
  code += `      let effectiveStrategy: u32 = strategy;\n`;
  if (ruleReconcileMeta.length > 0) {
    code += `      switch (ruleId) {\n`;
    for (let rIdx = 0; rIdx < ruleReconcileMeta.length; rIdx++) {
      const rm = ruleReconcileMeta[rIdx]!;
      const stratAssign = rm.strategyCode !== undefined ? ` effectiveStrategy = ${rm.strategyCode};` : "";
      if (rm.hasPhysBounds) {
        code += `        case ${rIdx}: srcPropHash = ${rm.srcPropHash} as u32; tgtPropHash = ${rm.tgtPropHash} as u32; hasPhysBounds = true; physMin = ${rm.minStr}; physMax = ${rm.maxStr};${stratAssign} break;\n`;
      } else {
        code += `        case ${rIdx}: srcPropHash = ${rm.srcPropHash} as u32; tgtPropHash = ${rm.tgtPropHash} as u32;${stratAssign} break;\n`;
      }
    }
    code += `        default: break;\n`;
    code += `      }\n`;
  }
  code += `      let srcVal = sourceNodeId != 0 ? graph.model.getProperty<f64>(sourceNodeId, srcPropHash) : 0.0;\n`;
  code += `      let tgtVal = targetNodeId != 0 ? graph.model.getProperty<f64>(targetNodeId, tgtPropHash) : 0.0;\n`;
  code += `      let recVal = hasPhysBounds ? tgg_reconcile_physics_simplex(slot, srcVal, tgtVal, physMin, physMax, corr) : tgg_reconcile_scalar(slot, srcVal, tgtVal, effectiveStrategy, corr);\n`;
  code += `      if (!corr.isConflicted(slot)) {\n`;
  code += `        if (sourceNodeId != 0) graph.model.setProperty<f64>(sourceNodeId, srcPropHash, recVal);\n`;
  code += `        if (targetNodeId != 0) graph.model.setProperty<f64>(targetNodeId, tgtPropHash, recVal);\n`;
  code += `        resolvedCount++;\n`;
  code += `      }\n`;
  code += `    }\n`;
  code += `  }\n`;
  code += `  return resolvedCount;\n`;
  code += `}\n`;

  const deriveIdentityKeys = (
    rule: TGGRuleOptions,
    srcB: Record<string, unknown>,
    tgtB: Record<string, unknown>,
    cs: TGGConstraint[],
  ): TGGIdentityKey[] => {
    if (rule.identityKeys && rule.identityKeys.length > 0) {
      return [...rule.identityKeys];
    }
    const keys: TGGIdentityKey[] = [];
    const seen = new Set<string>();
    const pushKey = (k: TGGIdentityKey) => {
      const sig = `${k.source}->${k.target}:${k.transform ?? "exact"}:${k.prefix ?? ""}`;
      if (!seen.has(sig)) {
        seen.add(sig);
        keys.push(k);
      }
    };

    // 1. Direct shared variable bindings across source & target patterns
    for (const [srcProp, srcVal] of Object.entries(srcB)) {
      if (typeof srcVal !== "string" || !srcVal.startsWith("__var_")) continue;
      for (const [tgtProp, tgtVal] of Object.entries(tgtB)) {
        if (tgtVal === srcVal) {
          pushKey({ source: srcProp, target: tgtProp, transform: "exact" });
        }
      }
    }

    // 2. Explicit eq(v(a), v(b)) and formatUri(v(id), prefix, v(iri)) constraints
    for (const c of cs) {
      if (c.kind === "eq") {
        const [a, b] = c.args;
        const srcProp = Object.keys(srcB).find((k) => srcB[k] === a || k === stripVarPrefix(a));
        const tgtProp = Object.keys(tgtB).find((k) => tgtB[k] === b || k === stripVarPrefix(b));
        if (srcProp && tgtProp) {
          pushKey({ source: srcProp, target: tgtProp, transform: "exact" });
        }
      } else if (c.kind === "formatUri") {
        const [idVar, prefix, targetVar] = c.args;
        const srcProp = Object.keys(srcB).find((k) => srcB[k] === idVar || k === stripVarPrefix(idVar));
        const tgtProp = Object.keys(tgtB).find((k) => tgtB[k] === targetVar || k === stripVarPrefix(targetVar));
        if (srcProp && tgtProp) {
          pushKey({
            source: srcProp,
            target: tgtProp,
            transform: "stripPrefix",
            prefix: typeof prefix === "string" ? prefix : undefined,
          });
        }
      }
    }
    return keys;
  };

  const extractFieldAliases = (cs: TGGConstraint[]): TGGFieldAliasEntry[] => {
    const out: TGGFieldAliasEntry[] = [];
    for (const c of cs) {
      if (c.kind === "fieldAlias") {
        const [srcF, tgtF, dict] = c.args;
        const sourceField = stripVarPrefix(srcF);
        const targetField = stripVarPrefix(tgtF);
        if (sourceField && targetField) {
          out.push({
            sourceField,
            targetField,
            ...(dict && typeof dict === "object" ? { aliases: dict as Record<string, string> } : {}),
          });
        }
      }
    }
    return out;
  };

  const compiledRulePlans: CompiledTGGRulePlan[] = activeRules.map((r) => {
    const srcBindings = (r.evaluatedSource?.bindings as Record<string, unknown>) || {};
    const tgtBindings = (r.evaluatedTarget?.bindings as Record<string, unknown>) || {};
    const rawCtx = typeof r.rule.context === "function" ? r.rule.context($proxy, vProxy) : r.rule.context;
    const evalCtxNode = (pat: unknown): string | undefined => {
      if (!pat) return undefined;
      const evaluated = typeof pat === "function" ? (pat as (...a: unknown[]) => unknown)($proxy, vProxy) : pat;
      if (evaluated && typeof evaluated === "object" && "nodeType" in evaluated) {
        const nt = (evaluated as { nodeType?: unknown }).nodeType;
        return typeof nt === "string" && nt.length > 0 ? nt : undefined;
      }
      return undefined;
    };
    const contextSourceType = evalCtxNode((rawCtx as { source?: unknown } | undefined)?.source);
    const contextTargetType = evalCtxNode((rawCtx as { target?: unknown } | undefined)?.target);
    const identityKeys = deriveIdentityKeys(r.rule, srcBindings, tgtBindings, r.constraints);
    const fieldAliases = extractFieldAliases(r.constraints);
    const allowCrossLanguageRef = r.rule.allowCrossLanguageRef ?? true;
    const relation: TGGRelationRole = r.rule.relation ?? r.rule.foreignKey?.relation ?? "aligned";

    return {
      ruleName: r.ruleName,
      sourceLang: r.sourceLang,
      targetLang: r.targetLang,
      sourceNodeType: r.sourceNodeType,
      targetNodeType: r.targetNodeType,
      ...(contextSourceType ? { contextSourceType } : {}),
      ...(contextTargetType ? { contextTargetType } : {}),
      sourceTypeId: getCollisionFreeNodeHash(r.sourceNodeType),
      targetTypeId: getCollisionFreeNodeHash(r.targetNodeType),
      sourceBindings: srcBindings,
      targetBindings: tgtBindings,
      constraints: r.constraints,
      identityKeys,
      ...(r.rule.foreignKey ? { foreignKey: r.rule.foreignKey } : {}),
      fieldAliases,
      allowCrossLanguageRef,
      relation,
      rule: r.rule,
    };
  });

  const resolutionManifest: TGGResolutionManifest = {
    rules: compiledRulePlans.map((rp) => ({
      ruleName: rp.ruleName,
      sourceLang: rp.sourceLang,
      targetLang: rp.targetLang,
      sourceNodeType: rp.sourceNodeType,
      targetNodeType: rp.targetNodeType,
      ...(rp.contextSourceType ? { contextSourceType: rp.contextSourceType } : {}),
      ...(rp.contextTargetType ? { contextTargetType: rp.contextTargetType } : {}),
      identityKeys: rp.identityKeys,
      ...(rp.foreignKey ? { foreignKey: rp.foreignKey } : {}),
      fieldAliases: rp.fieldAliases,
      allowCrossLanguageRef: rp.allowCrossLanguageRef,
      relation: rp.relation,
      priority: rp.rule.priority ?? 0,
    })),
  };

  const plan: CompiledTGGPlan = {
    rules: compiledRulePlans,
    typeMaps: _typeMaps,
    cpaReport,
    losslessnessReport,
    resolutionManifest,
  };

  return {
    sourceCode: code,
    ruleCount: activeRules.length,
    ruleNames,
    plan,
    cpaReport,
    losslessnessReport,
  };
}

/**
 * Builds the unified, CPA- and losslessness-validated CompiledTGGPlan IR
 * shared by both the WASM compiler and the TypeScript host runtime.
 */
export function planTGGRules(
  config: PolyglotConfig | TGGRuleOptions[],
  options: {
    sourceLang?: string | undefined;
    targetLang?: string | undefined;
    strictCpa?: boolean | undefined;
    verifyLossless?: boolean | undefined;
    syntaxTypes?: Map<string, number> | Record<string, number> | undefined;
  } = {},
): CompiledTGGPlan {
  return compileTGGRules(config, options).plan!;
}

/**
 * Compact binary TGG bytecode artifact consumed by `tgg_bytecode_vm.ts` inside `modelscript-core.wasm`.
 */
export interface CompiledTGGBytecode {
  ruleCount: number;
  bytes: Uint8Array;
}

const TGG_OP_GUARD_SRC_U32 = 1;
const TGG_OP_GUARD_SRC_F64 = 2;
const TGG_OP_GUARD_TGT_U32 = 3;
const TGG_OP_GUARD_TGT_F64 = 4;
const TGG_OP_NAC_SRC_CHILD = 5;
const TGG_OP_COPY_BIND_U32 = 6;
const TGG_OP_COPY_BIND_F64 = 7;
const TGG_OP_SET_SRC_CONST_U32 = 8;
const TGG_OP_SET_SRC_CONST_F64 = 9;
const TGG_OP_SET_TGT_CONST_U32 = 10;
const TGG_OP_SET_TGT_CONST_F64 = 11;
const TGG_OP_EQ_U32 = 12;
const TGG_OP_EQ_F64 = 13;
const TGG_OP_DEFAULT_TGT_U32 = 14;
const TGG_OP_DEFAULT_TGT_F64 = 15;
const TGG_OP_TYPE_MAP_ENTRY = 16;
const TGG_OP_FORMAT_URI = 17;
const TGG_OP_MAP_LIST = 18;
const TGG_OP_COMPUTE = 19;
const TGG_OP_PATH_HOP = 20;
const TGG_OP_PATH_FINISH = 21;
const TGG_OP_FOREACH_CHILD = 22;
const TGG_OP_FOREACH_EQ = 23;
const TGG_OP_INVERTIBLE_AFFINE = 24;
const TGG_OP_INVERTIBLE_OFFSET = 25;
const TGG_OP_INVERTIBLE_PREFIX = 26;
const TGG_OP_COMPLEMENT_FIELD = 27;

/**
 * Serializes a compiled TGG transformation plan into a 4/8-byte aligned bytecode image
 * executable directly by `tgg_bytecode_vm.ts` without per-language AssemblyScript codegen.
 */
export function serializeTGGPlanToBytecode(plan: CompiledTGGPlan): CompiledTGGBytecode {
  const rules = plan.rules;
  const ruleCount = rules.length;
  const typeMaps = plan.typeMaps || {};

  // Build UTF-8 string pool for URI prefixes ([len:u32, utf8..., zero pad to 4B])
  const stringPoolChunks: Uint8Array[] = [];
  const stringPoolOffsets = new Map<string, number>();
  let stringPoolLen = 0;
  const internPoolStr = (s: string): number => {
    if (!s) return 0xffffffff;
    const existing = stringPoolOffsets.get(s);
    if (existing !== undefined) return existing;
    const utf8 = new TextEncoder().encode(s);
    const alignedPayload = (utf8.length + 3) & ~3;
    const entry = new Uint8Array(4 + alignedPayload);
    new DataView(entry.buffer).setUint32(0, utf8.length, true);
    entry.set(utf8, 4);
    const off = stringPoolLen;
    stringPoolOffsets.set(s, off);
    stringPoolChunks.push(entry);
    stringPoolLen += entry.length;
    return off;
  };

  interface EncodedOp {
    op: number;
    a: number;
    b: number;
    c: number;
    f64Val?: number;
    u32Val?: number;
  }

  const ruleNameToIdx = new Map<string, number>();
  for (let i = 0; i < rules.length; i++) {
    ruleNameToIdx.set(rules[i]!.ruleName, i);
  }

  // Sort rule indices by descending priority for dispatch
  const priorityOrder = rules
    .map((r, idx) => ({ idx, priority: r.rule.priority ?? 0 }))
    .sort((a, b) => b.priority - a.priority)
    .map((x) => x.idx);

  const ops: EncodedOp[] = [];
  const ruleRecords: Array<{
    ruleId: number;
    srcHash16: number;
    tgtHash16: number;
    ctxSrcHash16: number;
    ctxTgtHash16: number;
    srcLangHash16: number;
    tgtLangHash16: number;
    strategyCode: number;
    physMin: number;
    physMax: number;
    recSrcPropHash: number;
    recTgtPropHash: number;
    flags: number;
    opByteOffset: number;
    opCount: number;
  }> = [];

  // Reused helper for affine extraction of simple single-variable expressions `a*x + b`
  const extractAffine = (exprStr: string): { scale: number; offset: number } => {
    let s = String(exprStr || "").trim();
    const eqIdx = s.indexOf("==");
    if (eqIdx !== -1) s = s.slice(eqIdx + 2).trim();
    else {
      const aIdx = s.indexOf("=");
      if (aIdx !== -1) s = s.slice(aIdx + 1).trim();
    }
    const clean = s.replace(/v\(["']?[a-zA-Z_]\w*["']?\)|__var_[a-zA-Z_]\w*|[a-zA-Z_]\w*/g, "X");
    const evalExpr = (expr: string, xVal: number): number => {
      let pos = 0;
      const skipWs = () => {
        while (pos < expr.length && /\s/.test(expr[pos]!)) pos++;
      };
      const parseAddSub = (): number => {
        let left = parseMulDiv();
        while (true) {
          skipWs();
          const ch = expr[pos];
          if (ch === "+") {
            pos++;
            left += parseMulDiv();
          } else if (ch === "-") {
            pos++;
            left -= parseMulDiv();
          } else {
            break;
          }
        }
        return left;
      };
      const parseMulDiv = (): number => {
        let left = parseUnary();
        while (true) {
          skipWs();
          const ch = expr[pos];
          if (ch === "*") {
            pos++;
            left *= parseUnary();
          } else if (ch === "/") {
            pos++;
            left /= parseUnary();
          } else {
            break;
          }
        }
        return left;
      };
      const parseUnary = (): number => {
        skipWs();
        const ch = expr[pos];
        if (ch === "+") {
          pos++;
          return parseUnary();
        }
        if (ch === "-") {
          pos++;
          return -parseUnary();
        }
        return parsePrimary();
      };
      const parsePrimary = (): number => {
        skipWs();
        const ch = expr[pos];
        if (ch === "(") {
          pos++;
          const val = parseAddSub();
          skipWs();
          if (expr[pos] !== ")") return Number.NaN;
          pos++;
          return val;
        }
        if (ch === "X") {
          pos++;
          return xVal;
        }
        const match = /^(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/.exec(expr.slice(pos));
        if (!match) return Number.NaN;
        pos += match[0].length;
        return Number(match[0]);
      };
      const result = parseAddSub();
      skipWs();
      return pos === expr.length ? result : Number.NaN;
    };
    const y0 = evalExpr(clean, 0);
    const y1 = evalExpr(clean, 1);
    const y2 = evalExpr(clean, 2);
    if (Number.isFinite(y0) && Number.isFinite(y1) && Number.isFinite(y2)) {
      const slope1 = y1 - y0;
      const slope2 = y2 - y1;
      if (Math.abs(slope1 - slope2) <= 1e-9 * (1 + Math.abs(slope1))) {
        return { scale: slope1, offset: y0 };
      }
    }
    return { scale: 1, offset: 0 };
  };

  for (let idx = 0; idx < rules.length; idx++) {
    const rp = rules[idx]!;
    const srcB = rp.sourceBindings || {};
    const tgtB = rp.targetBindings || {};
    const constraints = rp.constraints || [];

    const numericVars = new Set<string>();
    const numericProps = new Set<string>();
    for (const [k, v] of Object.entries(srcB)) {
      if (typeof v === "number") numericProps.add(k);
    }
    for (const [k, v] of Object.entries(tgtB)) {
      if (typeof v === "number") numericProps.add(k);
    }
    for (const c of constraints) {
      if (c.kind === "reconcile" || c.kind === "reconcilePhysics" || c.kind === "invertible" || c.kind === "compute") {
        for (const arg of c.args) {
          if (typeof arg === "string" && arg.startsWith("__var_")) {
            numericVars.add(arg);
            numericProps.add(stripVarPrefix(arg));
          }
        }
      }
    }
    for (const [k, v] of Object.entries(srcB)) {
      if (typeof v === "string" && numericVars.has(v)) numericProps.add(k);
    }
    for (const [k, v] of Object.entries(tgtB)) {
      if (typeof v === "string" && numericVars.has(v)) numericProps.add(k);
    }

    const opStartIdx = ops.length;

    // 1. Source literal guards
    for (const [srcProp, srcVal] of Object.entries(srcB)) {
      const h = getDJB2Hash(srcProp) >>> 0;
      if (typeof srcVal === "string" && !srcVal.startsWith("__var_")) {
        ops.push({ op: TGG_OP_GUARD_SRC_U32, a: h, b: getDJB2Hash(srcVal) >>> 0, c: 0 });
      } else if (typeof srcVal === "number") {
        ops.push({ op: TGG_OP_GUARD_SRC_F64, a: h, b: 0, c: 0, f64Val: srcVal });
      } else if (typeof srcVal === "boolean") {
        ops.push({ op: TGG_OP_GUARD_SRC_U32, a: h, b: srcVal ? 1 : 0, c: 0 });
      }
    }

    // 2. Target literal guards
    for (const [tgtProp, tgtVal] of Object.entries(tgtB)) {
      const h = getDJB2Hash(tgtProp) >>> 0;
      if (typeof tgtVal === "string" && !tgtVal.startsWith("__var_")) {
        ops.push({ op: TGG_OP_GUARD_TGT_U32, a: h, b: getDJB2Hash(tgtVal) >>> 0, c: 0 });
      } else if (typeof tgtVal === "number") {
        ops.push({ op: TGG_OP_GUARD_TGT_F64, a: h, b: 0, c: 0, f64Val: tgtVal });
      } else if (typeof tgtVal === "boolean") {
        ops.push({ op: TGG_OP_GUARD_TGT_U32, a: h, b: tgtVal ? 1 : 0, c: 0 });
      }
    }

    // 3. NAC constraints (`not`)
    for (const c of constraints) {
      if (c.kind === "not") {
        const [forbiddenPattern] = c.args;
        const evalPat =
          typeof forbiddenPattern === "function"
            ? (forbiddenPattern as (a: unknown, b: unknown) => { nodeType?: string })({}, (s: string) => `__var_${s}`)
            : (forbiddenPattern as { nodeType?: string } | undefined);
        const fType = evalPat?.nodeType || String(forbiddenPattern);
        ops.push({ op: TGG_OP_NAC_SRC_CHILD, a: getDJB2Hash(fType) & 0xffff, b: 0, c: 0 });
      }
    }

    // 4. Direct shared bindings + literal constants
    for (const [tgtProp, tgtVal] of Object.entries(tgtB)) {
      const tgtH = getDJB2Hash(tgtProp) >>> 0;
      if (typeof tgtVal === "string" && tgtVal.startsWith("__var_")) {
        const matchedSrc = Object.keys(srcB).find((k) => srcB[k] === tgtVal);
        if (matchedSrc) {
          const srcH = getDJB2Hash(matchedSrc) >>> 0;
          const isNum = numericProps.has(tgtProp) || numericProps.has(matchedSrc);
          ops.push({ op: isNum ? TGG_OP_COPY_BIND_F64 : TGG_OP_COPY_BIND_U32, a: srcH, b: tgtH, c: 0 });
        }
      } else if (typeof tgtVal === "boolean") {
        ops.push({ op: TGG_OP_SET_TGT_CONST_U32, a: tgtH, b: tgtVal ? 1 : 0, c: 0 });
      } else if (typeof tgtVal === "number") {
        ops.push({ op: TGG_OP_SET_TGT_CONST_F64, a: tgtH, b: 0, c: 0, f64Val: tgtVal });
      } else if (typeof tgtVal === "string") {
        ops.push({ op: TGG_OP_SET_TGT_CONST_U32, a: tgtH, b: getDJB2Hash(tgtVal) >>> 0, c: 0 });
      }
    }
    for (const [srcProp, srcVal] of Object.entries(srcB)) {
      const srcH = getDJB2Hash(srcProp) >>> 0;
      if (typeof srcVal === "boolean") {
        ops.push({ op: TGG_OP_SET_SRC_CONST_U32, a: srcH, b: srcVal ? 1 : 0, c: 0 });
      } else if (typeof srcVal === "number") {
        ops.push({ op: TGG_OP_SET_SRC_CONST_F64, a: srcH, b: 0, c: 0, f64Val: srcVal });
      } else if (typeof srcVal === "string" && !srcVal.startsWith("__var_")) {
        ops.push({ op: TGG_OP_SET_SRC_CONST_U32, a: srcH, b: getDJB2Hash(srcVal) >>> 0, c: 0 });
      }
    }

    // 5. Declarative constraints
    for (const c of constraints) {
      if (c.kind === "eq") {
        const [a, b] = c.args;
        const aName = stripVarPrefix(a);
        const bName = stripVarPrefix(b);
        const srcProp = Object.keys(srcB).find((k) => srcB[k] === a || k === aName || srcB[k] === b || k === bName);
        const tgtProp = Object.keys(tgtB).find((k) => tgtB[k] === b || k === bName || tgtB[k] === a || k === aName);
        if (srcProp && tgtProp) {
          const isNum = numericProps.has(srcProp) || numericProps.has(tgtProp);
          ops.push({
            op: isNum ? TGG_OP_EQ_F64 : TGG_OP_EQ_U32,
            a: getDJB2Hash(srcProp) >>> 0,
            b: getDJB2Hash(tgtProp) >>> 0,
            c: 0,
          });
        }
      } else if (c.kind === "defaultVal") {
        const [targetVar, defVal] = c.args;
        const tgtProp = findBoundProperty(tgtB, targetVar, stripVarPrefix(targetVar));
        const tgtH = getDJB2Hash(tgtProp) >>> 0;
        if (typeof defVal === "boolean") {
          ops.push({ op: TGG_OP_DEFAULT_TGT_U32, a: tgtH, b: defVal ? 1 : 0, c: 0 });
        } else if (typeof defVal === "number") {
          ops.push({ op: TGG_OP_DEFAULT_TGT_F64, a: tgtH, b: 0, c: 0, f64Val: defVal });
        } else if (typeof defVal === "string") {
          ops.push({ op: TGG_OP_DEFAULT_TGT_U32, a: tgtH, b: getDJB2Hash(defVal) >>> 0, c: 0 });
        }
      } else if (c.kind === "typeMap") {
        const [sourceVar, targetVar, mapKey] = c.args;
        const srcProp = findBoundProperty(srcB, sourceVar, "type");
        const tgtProp = findBoundProperty(tgtB, targetVar, "type");
        const srcH = getDJB2Hash(srcProp) >>> 0;
        const tgtH = getDJB2Hash(tgtProp) >>> 0;
        const mapObj: Record<string, string> | undefined =
          typeof mapKey === "string"
            ? typeMaps[mapKey]
            : typeof mapKey === "object" && mapKey !== null
              ? (mapKey as Record<string, string>)
              : undefined;
        if (mapObj) {
          for (const [k, v] of Object.entries(mapObj)) {
            ops.push({
              op: TGG_OP_TYPE_MAP_ENTRY,
              a: srcH,
              b: tgtH,
              c: getDJB2Hash(k) >>> 0,
              u32Val: getDJB2Hash(String(v)) >>> 0,
            });
          }
        }
      } else if (c.kind === "formatUri") {
        const [idVar, prefix, targetVar] = c.args;
        const srcProp = findBoundProperty(srcB, idVar, "id");
        const tgtProp = findBoundProperty(tgtB, targetVar, "iri");
        const prefixStr = prefix ? String(prefix) : "";
        ops.push({
          op: TGG_OP_FORMAT_URI,
          a: getDJB2Hash(srcProp) >>> 0,
          b: getDJB2Hash(tgtProp) >>> 0,
          c: internPoolStr(prefixStr),
          u32Val: prefixStr ? getDJB2Hash(prefixStr) >>> 0 : 0,
        });
      } else if (c.kind === "mapList") {
        const [sourceListVar, targetListVar, mapper] = c.args;
        const srcProp = findBoundProperty(srcB, sourceListVar, "items");
        const tgtProp = findBoundProperty(tgtB, targetListVar, "items");
        const mapperIdx = typeof mapper === "string" ? (ruleNameToIdx.get(mapper) ?? 0xffffffff) : 0xffffffff;
        ops.push({
          op: TGG_OP_MAP_LIST,
          a: getDJB2Hash(srcProp) >>> 0,
          b: getDJB2Hash(tgtProp) >>> 0,
          c: mapperIdx,
        });
      } else if (c.kind === "compute") {
        const [targetVar, queryName, sourceVar] = c.args;
        const srcProp = findBoundProperty(srcB, sourceVar, "value");
        const tgtProp = findBoundProperty(tgtB, targetVar, "value");
        ops.push({
          op: TGG_OP_COMPUTE,
          a: getDJB2Hash(srcProp) >>> 0,
          b: getDJB2Hash(tgtProp) >>> 0,
          c: getDJB2Hash(String(queryName || "compute")) >>> 0,
        });
      } else if (c.kind === "path") {
        const [sourceVar, pathString, targetVar] = c.args;
        const srcProp = findBoundProperty(srcB, sourceVar, "source");
        const tgtProp = findBoundProperty(tgtB, targetVar, "target");
        const segments = String(pathString || "")
          .split(/[./]+/)
          .map((s) => s.trim())
          .filter(Boolean);
        for (const seg of segments) {
          ops.push({ op: TGG_OP_PATH_HOP, a: getDJB2Hash(seg) >>> 0, b: 0, c: 0 });
        }
        const lastSegHash = segments.length > 0 ? getDJB2Hash(segments[segments.length - 1]!) >>> 0 : 0;
        ops.push({
          op: TGG_OP_PATH_FINISH,
          a: getDJB2Hash(srcProp) >>> 0,
          b: getDJB2Hash(tgtProp) >>> 0,
          c: lastSegHash,
        });
      } else if (c.kind === "forEach") {
        const [collectionVar, , bodyConstraints] = c.args;
        const srcProp = findBoundProperty(srcB, collectionVar, "children");
        const tgtProp = findBoundProperty(tgtB, collectionVar, srcProp);
        const eqPairs: Array<[number, number]> = [];
        if (Array.isArray(bodyConstraints)) {
          for (const bc of bodyConstraints) {
            if (bc && bc.kind === "eq" && Array.isArray(bc.args)) {
              eqPairs.push([
                getDJB2Hash(stripVarPrefix(bc.args[0]) || "value") >>> 0,
                getDJB2Hash(stripVarPrefix(bc.args[1]) || "value") >>> 0,
              ]);
            }
          }
        }
        ops.push({
          op: TGG_OP_FOREACH_CHILD,
          a: getDJB2Hash(srcProp) >>> 0,
          b: getDJB2Hash(tgtProp) >>> 0,
          c: eqPairs.length,
        });
        for (const [pa, pb] of eqPairs) {
          ops.push({ op: TGG_OP_FOREACH_EQ, a: pa, b: pb, c: 0 });
        }
      } else if (c.kind === "exprMap") {
        const [srcExpr, tgtExpr] = c.args;
        const srcProp = findBoundProperty(srcB, srcExpr, stripVarPrefix(srcExpr));
        const tgtProp = findBoundProperty(tgtB, tgtExpr, stripVarPrefix(tgtExpr));
        ops.push({ op: TGG_OP_EQ_U32, a: getDJB2Hash(srcProp) >>> 0, b: getDJB2Hash(tgtProp) >>> 0, c: 0 });
      } else if (c.kind === "physicalPort") {
        const [acrossVar, flowVar] = c.args;
        ops.push({
          op: TGG_OP_EQ_U32,
          a: getDJB2Hash(findBoundProperty(srcB, acrossVar, stripVarPrefix(acrossVar))) >>> 0,
          b: getDJB2Hash(findBoundProperty(tgtB, acrossVar, stripVarPrefix(acrossVar))) >>> 0,
          c: 0,
        });
        ops.push({
          op: TGG_OP_EQ_U32,
          a: getDJB2Hash(findBoundProperty(srcB, flowVar, stripVarPrefix(flowVar))) >>> 0,
          b: getDJB2Hash(findBoundProperty(tgtB, flowVar, stripVarPrefix(flowVar))) >>> 0,
          c: 0,
        });
      } else if (c.kind === "complement") {
        const [fields] = c.args as [string[]?];
        for (const f of fields || []) {
          ops.push({ op: TGG_OP_COMPLEMENT_FIELD, a: getDJB2Hash(f) >>> 0, b: 0, c: 0 });
        }
      } else if (c.kind === "invertible") {
        const [fwd] = c.args;
        const tgtDefaultProp = Object.keys(tgtB)[0] || "value";
        const inv = invertExpression(String(fwd || ""), tgtDefaultProp);
        const srcProp = findBoundProperty(srcB, inv.sourceVar || Object.keys(srcB)[0], "value");
        const tgtProp = findBoundProperty(tgtB, inv.targetVar || tgtDefaultProp, "value");
        const srcH = getDJB2Hash(srcProp) >>> 0;
        const tgtH = getDJB2Hash(tgtProp) >>> 0;
        if (inv.kind === "prefix") {
          const prefixMatch = String(fwd || "")
            .trim()
            .match(/^"([^"]+)"/);
          const prefixStr = prefixMatch ? prefixMatch[1]! : "";
          ops.push({
            op: TGG_OP_INVERTIBLE_PREFIX,
            a: srcH,
            b: tgtH,
            c: internPoolStr(prefixStr),
            u32Val: prefixStr ? getDJB2Hash(prefixStr) >>> 0 : 0,
          });
        } else {
          const { scale, offset } = extractAffine(String(fwd || ""));
          ops.push({ op: TGG_OP_INVERTIBLE_AFFINE, a: srcH, b: tgtH, c: 1, f64Val: scale });
          ops.push({ op: TGG_OP_INVERTIBLE_OFFSET, a: srcH, b: tgtH, c: 1, f64Val: offset });
        }
      }
    }

    const recPhys = constraints.find((c) => c.kind === "reconcilePhysics");
    const recScalar = constraints.find((c) => c.kind === "reconcile");
    const activeRecArgs = recPhys?.args || recScalar?.args;
    const defSrc = Object.keys(srcB)[0] || "value";
    const defTgt = Object.keys(tgtB)[0] || "value";
    const recSrcHash = getDJB2Hash(activeRecArgs ? findBoundProperty(srcB, activeRecArgs[0], defSrc) : defSrc) >>> 0;
    const recTgtHash = getDJB2Hash(activeRecArgs ? findBoundProperty(tgtB, activeRecArgs[1], defTgt) : defTgt) >>> 0;
    const physBounds = (recPhys?.args?.[2] as { min?: number; max?: number } | undefined) || { min: 0, max: 1000 };
    const rawStrat = typeof recScalar?.args?.[2] === "string" ? recScalar.args[2] : undefined;
    const strategyCode =
      rawStrat === "source-wins"
        ? 1
        : rawStrat === "target-wins"
          ? 2
          : rawStrat === "prefer-narrower-range" || rawStrat === "narrower-range"
            ? 3
            : rawStrat === "physics-simplex"
              ? 4
              : 0;
    let rFlags = 0;
    if (recPhys) rFlags |= 1;
    if (recScalar) rFlags |= 2;

    ruleRecords.push({
      ruleId: idx,
      srcHash16: rp.sourceTypeId & 0xffff,
      tgtHash16: rp.targetTypeId & 0xffff,
      ctxSrcHash16: rp.contextSourceType ? getDJB2Hash(rp.contextSourceType) & 0xffff : 0,
      ctxTgtHash16: rp.contextTargetType ? getDJB2Hash(rp.contextTargetType) & 0xffff : 0,
      srcLangHash16: rp.sourceLang ? getDJB2Hash(rp.sourceLang) & 0xffff : 0,
      tgtLangHash16: rp.targetLang ? getDJB2Hash(rp.targetLang) & 0xffff : 0,
      strategyCode,
      physMin: physBounds.min ?? 0,
      physMax: physBounds.max ?? 1000,
      recSrcPropHash: recSrcHash,
      recTgtPropHash: recTgtHash,
      flags: rFlags,
      opByteOffset: opStartIdx * 24,
      opCount: ops.length - opStartIdx,
    });
  }

  // Binary layout (8-byte aligned throughout):
  // [24B Header] [priorityOrder: ruleCount*4 rounded to 8B] [ruleRecords: ruleCount*72] [ops: ops.length*24] [stringPool]
  const HEADER_BYTES = 24;
  const prioBytes = (ruleCount * 4 + 7) & ~7;
  const rulesOffset = HEADER_BYTES + prioBytes;
  const RULE_REC_BYTES = 72;
  const opStreamOffset = rulesOffset + ruleCount * RULE_REC_BYTES;
  const OP_BYTES = 24;
  const strPoolOffset = opStreamOffset + ops.length * OP_BYTES;
  const totalBytes = strPoolOffset + stringPoolLen;

  const out = new Uint8Array(totalBytes);
  const dv = new DataView(out.buffer);
  // Header
  dv.setUint32(0, 0x4247544d, true); // "MTGB"
  dv.setUint32(4, 1, true); // version
  dv.setUint32(8, ruleCount, true);
  dv.setUint32(12, opStreamOffset, true);
  dv.setUint32(16, strPoolOffset, true);
  dv.setUint32(20, rulesOffset, true);

  for (let i = 0; i < priorityOrder.length; i++) {
    dv.setUint32(HEADER_BYTES + i * 4, priorityOrder[i]!, true);
  }

  for (let i = 0; i < ruleRecords.length; i++) {
    const r = ruleRecords[i]!;
    const base = rulesOffset + i * RULE_REC_BYTES;
    dv.setUint32(base + 0, r.ruleId, true);
    dv.setUint32(base + 4, r.srcHash16, true);
    dv.setUint32(base + 8, r.tgtHash16, true);
    dv.setUint32(base + 12, r.ctxSrcHash16, true);
    dv.setUint32(base + 16, r.ctxTgtHash16, true);
    dv.setUint32(base + 20, r.srcLangHash16, true);
    dv.setUint32(base + 24, r.tgtLangHash16, true);
    dv.setUint32(base + 28, r.strategyCode, true);
    dv.setFloat64(base + 32, r.physMin, true);
    dv.setFloat64(base + 40, r.physMax, true);
    dv.setUint32(base + 48, r.recSrcPropHash, true);
    dv.setUint32(base + 52, r.recTgtPropHash, true);
    dv.setUint32(base + 56, r.flags, true);
    dv.setUint32(base + 60, r.opByteOffset, true);
    dv.setUint32(base + 64, r.opCount, true);
    dv.setUint32(base + 68, 0, true);
  }

  for (let i = 0; i < ops.length; i++) {
    const o = ops[i]!;
    const base = opStreamOffset + i * OP_BYTES;
    dv.setUint32(base + 0, o.op, true);
    dv.setUint32(base + 4, o.a >>> 0, true);
    dv.setUint32(base + 8, o.b >>> 0, true);
    dv.setUint32(base + 12, o.c >>> 0, true);
    if (o.f64Val !== undefined) {
      dv.setFloat64(base + 16, o.f64Val, true);
    } else if (o.u32Val !== undefined) {
      dv.setUint32(base + 16, o.u32Val >>> 0, true);
    }
  }

  let sPos = strPoolOffset;
  for (const ch of stringPoolChunks) {
    out.set(ch, sPos);
    sPos += ch.length;
  }

  return { ruleCount, bytes: out };
}
