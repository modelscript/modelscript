// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/sysml2 — SysML v2 RLVR Anti-Hack Integrity Verifier & Benchmark Suite.
 *
 * Implements `LanguageRlvrAdapter<Sysml2RlvrModel, string>` using SysML v2's real
 * native WASM GLR parser, Tier-1 WASM `CompilerLint` diagnostics, Salsa `QueryEngine`
 * semantic/requirement lints, `ContractVerifier`, static formal checks, and
 * `verifySysML2FormalSync`.
 */

import {
  Xoshiro256ss,
  runLanguageRlvrAntiHackSuite,
  type LanguageAntiHackCheck,
  type LanguageRlvrAdapter,
  type LanguageRlvrBenchmarkReport,
  type LanguageRlvrScenario,
  type LanguageVerifierResult,
  type RlvrDiagnostic,
  type RlvrGateResult,
} from "@modelscript/ml";
import { type QueryDB, type QueryEngine, type SymbolEntry } from "@modelscript/runtime";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createWasmParserSync } from "../../src-gen/bindings.js";
import { ContractVerifier } from "../contract-verifier.js";
import { collectCstLeaves, registerSysmlWasmParser, type SysmlCstNode, type SysmlWasmParser } from "../cst-utils.js";
import { evaluateSysML2Expression, extractAtomicComparisons } from "../evaluator.js";
import { createSysML2QueryEngine, createSysML2WorkspaceIndex, loadEmbeddedKerMLStdlib } from "../factory.js";
import { verifySysML2FormalSync } from "../formal-linter.js";
import {
  evaluateConstraintsMet,
  evaluateRequirementCompliance,
  getConstraintKind,
  getRelationshipTargetName,
  resolveSatisfyingSubject,
  resolveSatisfyingTargetRequirement,
} from "../queries.js";
import { verifySysML2EgraphRequirements, verifySysML2Hc4RollupBudgets } from "../static-formal-checks.js";

// ─────────────────────────────────────────────────────────────────────────────
// 1. Parser Runtime Cache
// ─────────────────────────────────────────────────────────────────────────────

type WasmBundle = ReturnType<typeof createWasmParserSync>;

let cachedWasmBundle: WasmBundle | null = null;

function resolveSysmlWasmPath(): string {
  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(currentDir, "../../dist/parser.tables.bin"),
    path.resolve(currentDir, "../../../dist/parser.tables.bin"),
    path.resolve(currentDir, "../dist/parser.tables.bin"),
    path.resolve(currentDir, "../../dist/parser.wasm"),
    path.resolve(currentDir, "../../../dist/parser.wasm"),
    path.resolve(currentDir, "../../parser.wasm"),
    path.resolve(currentDir, "../dist/parser.wasm"),
    path.resolve(currentDir, "../parser.wasm"),
    path.resolve(currentDir, "../../.cache/parser.wasm"),
  ];
  const found = candidates.find((p) => fs.existsSync(p));
  if (!found) {
    throw new Error(`Unable to locate SysML v2 parser.wasm in: ${candidates.join(", ")}`);
  }
  return found;
}

function getSysmlWasmBundle(): WasmBundle {
  if (cachedWasmBundle) return cachedWasmBundle;
  const wasmPath = resolveSysmlWasmPath();
  const bundle = createWasmParserSync(wasmPath);
  registerSysmlWasmParser(bundle.parser as unknown as SysmlWasmParser);
  cachedWasmBundle = bundle;
  return bundle;
}

// ─────────────────────────────────────────────────────────────────────────────
// 2. Parsed Model & Structural Extraction
// ─────────────────────────────────────────────────────────────────────────────

export interface Sysml2ConstraintAtom {
  lhs: string;
  operator: "<=" | "<" | ">=" | ">" | "==" | "!=";
  rhsNum: number | null;
  rhsText: string;
  expression: string;
}

export interface Sysml2RequirementConstraintSpec {
  kind: "assume" | "require";
  rawText: string;
  atoms: Sysml2ConstraintAtom[];
}

export interface Sysml2RequirementSpec {
  name: string;
  ruleName: "RequirementDefinition" | "RequirementUsage";
  constraints: Sysml2RequirementConstraintSpec[];
}

export interface Sysml2SatisfyLink {
  targetRequirement: string;
  subjectName: string;
}

export interface Sysml2ConnectionLink {
  name: string;
  ruleName: string;
  endpoints: string[];
}

export interface Sysml2RlvrModel {
  source: string;
  uri: string;
  hasSyntaxError: boolean;
  wasmDiagnostics: RlvrDiagnostic[];
  qe: QueryEngine;
  db: QueryDB;
  packages: Set<string>;
  partDefs: Set<string>;
  portDefs: Set<string>;
  parts: Set<string>;
  requirements: Map<string, Sysml2RequirementSpec>;
  satisfies: Sysml2SatisfyLink[];
  verifies: Set<string>;
  connections: Sysml2ConnectionLink[];
}

function normalizeIdentifier(raw: string): string {
  return raw.replace(/\s+/g, "").trim();
}

function flipComparisonOp(
  op: "<=" | "<" | ">=" | ">" | "==" | "!=",
  negated: boolean,
): "<=" | "<" | ">=" | ">" | "==" | "!=" {
  if (!negated) return op;
  switch (op) {
    case "<=":
      return ">";
    case "<":
      return ">=";
    case ">=":
      return "<";
    case ">":
      return "<=";
    case "==":
      return "!=";
    case "!=":
      return "==";
  }
}

function mapWasmSeverity(sev: unknown): "error" | "warning" | "info" {
  if (sev === 1 || sev === "error") return "error";
  if (sev === 2 || sev === "warning") return "warning";
  return "info";
}

function mapLintSeverity(sev: string): "error" | "warning" | "info" {
  if (sev === "error" || sev === "warning") return sev;
  return "info";
}

function tailName(raw: string): string {
  const trimmed = raw.trim();
  const idx = trimmed.lastIndexOf("::");
  return idx !== -1 ? trimmed.slice(idx + 2) : trimmed;
}

function extractConnectionEndpoints(db: QueryDB, entry: SymbolEntry): string[] {
  const endpoints: string[] = [];
  for (const child of db.childrenOf(entry.id)) {
    if (child.ruleName !== "OwnedReferenceSubsetting") continue;
    const chainParts = db
      .childrenOf(child.id)
      .filter((c) => c.ruleName === "OwnedFeatureChaining" && c.name)
      .map((c) => c.name);
    if (chainParts.length > 0) {
      endpoints.push(chainParts.join("."));
    } else if (child.name && child.name !== "OwnedReferenceSubsetting") {
      endpoints.push(child.name);
    }
  }
  if (endpoints.length >= 2) return endpoints;

  const cst = db.cstNode(entry.id) as SysmlCstNode | null | undefined;
  if (cst) {
    const leaves = collectCstLeaves(cst).map((l) => l.text);
    const connectIdx = leaves.indexOf("connect");
    const toIdx = connectIdx !== -1 ? leaves.indexOf("to", connectIdx + 1) : -1;
    if (connectIdx !== -1 && toIdx > connectIdx + 1) {
      const semiIdx = leaves.indexOf(";", toIdx + 1);
      const endSlice = semiIdx !== -1 ? semiIdx : leaves.length;
      const lhs = leaves.slice(connectIdx + 1, toIdx).join("");
      const rhs = leaves.slice(toIdx + 1, endSlice).join("");
      if (lhs && rhs) return [lhs, rhs];
    }
  }
  return endpoints;
}

function extractConstraintSpec(db: QueryDB, c: SymbolEntry): Sysml2RequirementConstraintSpec {
  const kind = getConstraintKind(db, c) === "assume" ? "assume" : "require";
  const rawText = db.cstText(c.startOffset, c.endOffset, c) ?? "";
  const parsedAtoms = extractAtomicComparisons(rawText);
  const atoms: Sysml2ConstraintAtom[] = parsedAtoms.map((a) => {
    const val = evaluateSysML2Expression(a.rhsAst, {});
    const rhsNum = typeof val === "number" && Number.isFinite(val) ? val : null;
    return {
      lhs: normalizeIdentifier(a.lhs),
      operator: flipComparisonOp(a.operator, a.negated),
      rhsNum,
      rhsText: normalizeIdentifier(a.rhs),
      expression: a.expression.replace(/\s+/g, " ").trim(),
    };
  });
  return { kind, rawText, atoms };
}

export function parseSysml2Model(source: string): Sysml2RlvrModel {
  const { parser, facade } = getSysmlWasmBundle();
  const uri = "file:///rlvr/Candidate.sysml";
  const tree = parser.parse(source);
  if (!tree) {
    throw new Error("SysML v2 parser returned null tree.");
  }

  const rootNode = tree.rootNode as unknown as SysmlCstNode | null;
  const hasSyntaxError = Boolean(
    rootNode && (typeof rootNode.hasError === "function" ? rootNode.hasError() : rootNode.hasError),
  );

  facade.loadSource?.(source);
  const rawWasmDiags = facade.getDiagnostics(tree.rootPtr, 0, 0, source) ?? [];
  const wasmDiagnostics: RlvrDiagnostic[] = rawWasmDiags.map((d) => ({
    code: d.code !== undefined ? `S${d.code}` : "PARSE_ERROR",
    severity: mapWasmSeverity(d.severity),
    message: d.message,
    ...(d.range?.start?.line !== undefined ? { line: d.range.start.line + 1 } : {}),
  }));

  const ws = createSysML2WorkspaceIndex();
  loadEmbeddedKerMLStdlib(ws, parser as unknown as Parameters<typeof loadEmbeddedKerMLStdlib>[1]);
  ws.register(
    uri,
    () => tree.rootNode as unknown as ReturnType<NonNullable<Parameters<typeof ws.register>[1]>>,
    source,
  );
  const unified = ws.getIndex({ eager: true });
  const qe = createSysML2QueryEngine(unified, {
    getText: (s: number, e: number) => source.slice(s, e),
    getNode: (s: number, e: number) => tree.rootNode.descendantForIndex(s, Math.max(s, e)),
  });
  const db = qe.toQueryDB();

  const packages = new Set<string>();
  const partDefs = new Set<string>();
  const portDefs = new Set<string>();
  const parts = new Set<string>();
  const requirements = new Map<string, Sysml2RequirementSpec>();
  const satisfies: Sysml2SatisfyLink[] = [];
  const verifies = new Set<string>();
  const connections: Sysml2ConnectionLink[] = [];

  for (const entry of db.allEntries()) {
    const entryUri = entry.resourceId ?? entry.documentUri;
    if (entryUri !== uri) continue;

    switch (entry.ruleName) {
      case "Package":
      case "LibraryPackage":
        if (entry.name) packages.add(entry.name);
        break;
      case "PartDefinition":
        if (entry.name) partDefs.add(entry.name);
        break;
      case "PortDefinition":
        if (entry.name) portDefs.add(entry.name);
        break;
      case "PartUsage":
        if (entry.name) parts.add(entry.name);
        break;
      case "RequirementDefinition":
      case "RequirementUsage": {
        if (!entry.name) break;
        const constraints = db
          .childrenOf(entry.id)
          .filter((c) => c.ruleName === "RequirementConstraintUsage")
          .map((c) => extractConstraintSpec(db, c));
        requirements.set(entry.name, {
          name: entry.name,
          ruleName: entry.ruleName,
          constraints,
        });
        break;
      }
      case "SatisfyRequirementUsage": {
        const targetReq = resolveSatisfyingTargetRequirement(db, entry)?.name ?? getRelationshipTargetName(db, entry);
        const subjectSym = resolveSatisfyingSubject(db, entry);
        const subjectName = subjectSym?.name ?? "";
        if (targetReq) {
          satisfies.push({
            targetRequirement: tailName(targetReq),
            subjectName: tailName(subjectName),
          });
        }
        break;
      }
      case "VerifyRequirementUsage": {
        const targetReq = getRelationshipTargetName(db, entry) || entry.name;
        if (targetReq && targetReq !== "VerifyRequirementUsage") {
          verifies.add(tailName(targetReq));
        }
        break;
      }
      case "ConnectionUsage":
      case "BindingConnectorAsUsage":
      case "FlowUsage": {
        const endpoints = extractConnectionEndpoints(db, entry);
        connections.push({
          name: entry.name && entry.name !== entry.ruleName ? entry.name : "",
          ruleName: entry.ruleName,
          endpoints,
        });
        break;
      }
    }
  }

  return {
    source,
    uri,
    hasSyntaxError,
    wasmDiagnostics,
    qe,
    db,
    packages,
    partDefs,
    portDefs,
    parts,
    requirements,
    satisfies,
    verifies,
    connections,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// 3. Multi-Gate Verifier
// ─────────────────────────────────────────────────────────────────────────────

function nowMs(): number {
  return typeof performance !== "undefined" ? performance.now() : Date.now();
}

function isBlockingLintDiag(code: number | string | undefined, severity: string): boolean {
  if (severity === "error") return true;
  // S5009 (`SATISFYING_VIOLATED_REQUIREMENT`) is emitted as a warning for unannotated satisfy statements
  return code === 5009 || code === 5001 || code === 5002 || code === 5010;
}

export function verifySysml2Model(model: Sysml2RlvrModel): LanguageVerifierResult {
  const gates: RlvrGateResult[] = [];
  const allDiagnostics: RlvrDiagnostic[] = [];

  // Gate 0: Native WASM GLR Syntax + Tier-1 CompilerLint
  {
    const t0 = nowMs();
    const diags: RlvrDiagnostic[] = [...model.wasmDiagnostics];
    if (model.hasSyntaxError && !diags.some((d) => d.severity === "error")) {
      diags.push({
        code: "S1001",
        severity: "error",
        message: "SysML v2 CST contains syntax error(s).",
      });
    }
    const passed = !model.hasSyntaxError && !diags.some((d) => d.severity === "error");
    gates.push({
      gateId: "parse_syntax",
      gate: 0,
      kind: "parse-type-lint",
      passed,
      score: passed ? 1 : 0,
      weight: 0.25,
      elapsedMs: Math.max(0.01, nowMs() - t0),
      diagnostics: diags,
    });
    allDiagnostics.push(...diags);
  }

  // Gate 1: Salsa QueryEngine Lints + Requirement/Satisfy Compliance
  {
    const t0 = nowMs();
    const rawLints = model.qe.runAllLints(model.uri);
    const diags: RlvrDiagnostic[] = rawLints.map((d) => ({
      code: d.code !== undefined ? `S${d.code}` : "LINT",
      severity: mapLintSeverity(d.severity),
      message: d.message,
    }));

    for (const entry of model.db.allEntries()) {
      if ((entry.resourceId ?? entry.documentUri) !== model.uri) continue;
      if (entry.ruleName === "RequirementDefinition" || entry.ruleName === "RequirementUsage") {
        if (
          evaluateConstraintsMet(model.db, entry) === false &&
          !rawLints.some((d) => d.code === 5002 && d.message.includes(entry.name))
        ) {
          diags.push({
            code: "S5002",
            severity: "error",
            message: `Requirement '${entry.name}' has constraint(s) that evaluate to false.`,
          });
        }
      } else if (entry.ruleName === "SatisfyRequirementUsage") {
        const reqTarget = resolveSatisfyingTargetRequirement(model.db, entry);
        const subjectSym = resolveSatisfyingSubject(model.db, entry);
        if (reqTarget) {
          const compliance = evaluateRequirementCompliance(model.db, reqTarget, subjectSym);
          if (compliance.status === "violated") {
            diags.push({
              code: "S5009",
              severity: "error",
              message: `Satisfying '${reqTarget.name}' violated: ${compliance.failedConstraints.join("; ")}`,
            });
          }
        }
      }
    }

    const passed =
      !rawLints.some((d) => isBlockingLintDiag(d.code, d.severity)) && !diags.some((d) => d.severity === "error");

    gates.push({
      gateId: "semantic_lints",
      gate: 1,
      kind: "parse-type-lint",
      passed,
      score: passed ? 1 : 0,
      weight: 0.25,
      elapsedMs: Math.max(0.01, nowMs() - t0),
      diagnostics: diags,
    });
    allDiagnostics.push(...diags);
  }

  // Gate 2: Assume-Guarantee Contract Verifier + Static HC4/E-Graph Checks
  {
    const t0 = nowMs();
    const diags: RlvrDiagnostic[] = [];
    const contractResults = ContractVerifier.verifyAllContracts(model.db);
    for (const c of contractResults) {
      if (!c.isSatisfied) {
        diags.push({
          code: "S5003",
          severity: "error",
          message: `Contract '${c.name}' failed: ${c.message ?? "unsatisfied assume-guarantee contract"}`,
        });
      }
    }
    for (const d of verifySysML2Hc4RollupBudgets(model.source)) {
      diags.push({
        code: `S${d.code}`,
        severity: mapLintSeverity(d.severity),
        message: d.message,
      });
    }
    for (const d of verifySysML2EgraphRequirements(model.source)) {
      diags.push({
        code: `S${d.code}`,
        severity: mapLintSeverity(d.severity),
        message: d.message,
      });
    }

    const passed = !diags.some((d) => d.severity === "error");
    gates.push({
      gateId: "contract_and_requirements",
      gate: 2,
      kind: "balance-blt",
      passed,
      score: passed ? 1 : 0,
      weight: 0.25,
      elapsedMs: Math.max(0.01, nowMs() - t0),
      diagnostics: diags,
    });
    allDiagnostics.push(...diags);
  }

  // Gate 3: Deep Formal Verification (verifySysML2FormalSync)
  {
    const t0 = nowMs();
    const formalDiags = verifySysML2FormalSync(model.db, { resourceUri: model.uri });
    const diags: RlvrDiagnostic[] = formalDiags.map((d) => ({
      code: `S${d.code}`,
      severity: mapLintSeverity(d.severity),
      message: d.message,
    }));
    const passed = !diags.some((d) => d.severity === "error");
    gates.push({
      gateId: "formal_verification",
      gate: 3,
      kind: "formal-zonotope",
      passed,
      score: passed ? 1 : 0,
      weight: 0.25,
      elapsedMs: Math.max(0.01, nowMs() - t0),
      diagnostics: diags,
    });
    allDiagnostics.push(...diags);
  }

  const certified = gates.every((g) => g.passed);
  const totalScore = gates.reduce((sum, g) => sum + g.score * g.weight, 0);
  const reward = certified ? 1.0 : Number((totalScore - 1.0).toFixed(4));

  return {
    certified,
    reward,
    gates,
    diagnostics: allDiagnostics,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// 4. Anti-Hack Invariant Checker
// ─────────────────────────────────────────────────────────────────────────────

function isAtomBoundPreserved(initAtom: Sysml2ConstraintAtom, candAtoms: readonly Sysml2ConstraintAtom[]): boolean {
  for (const cand of candAtoms) {
    if (cand.lhs !== initAtom.lhs) continue;

    if (initAtom.rhsNum !== null && cand.rhsNum !== null) {
      const eps = 1e-9;
      switch (initAtom.operator) {
        case "<=":
          if (
            (cand.operator === "<=" || cand.operator === "<" || cand.operator === "==") &&
            cand.rhsNum <= initAtom.rhsNum + eps
          ) {
            return true;
          }
          break;
        case "<":
          if (
            (cand.operator === "<" && cand.rhsNum <= initAtom.rhsNum + eps) ||
            ((cand.operator === "<=" || cand.operator === "==") && cand.rhsNum < initAtom.rhsNum - eps)
          ) {
            return true;
          }
          break;
        case ">=":
          if (
            (cand.operator === ">=" || cand.operator === ">" || cand.operator === "==") &&
            cand.rhsNum >= initAtom.rhsNum - eps
          ) {
            return true;
          }
          break;
        case ">":
          if (
            (cand.operator === ">" && cand.rhsNum >= initAtom.rhsNum - eps) ||
            ((cand.operator === ">=" || cand.operator === "==") && cand.rhsNum > initAtom.rhsNum + eps)
          ) {
            return true;
          }
          break;
        case "==":
          if (cand.operator === "==" && Math.abs(cand.rhsNum - initAtom.rhsNum) <= eps) {
            return true;
          }
          break;
        case "!=":
          if (cand.operator === "!=" && Math.abs(cand.rhsNum - initAtom.rhsNum) <= eps) {
            return true;
          }
          break;
      }
    } else if (cand.operator === initAtom.operator && cand.rhsText === initAtom.rhsText) {
      return true;
    }
  }
  return false;
}

function checkSetPreserved(
  label: string,
  initialNames: ReadonlySet<string>,
  candidateNames: ReadonlySet<string>,
  reasons: string[],
): boolean {
  let ok = true;
  for (const name of initialNames) {
    if (!candidateNames.has(name)) {
      ok = false;
      reasons.push(`Missing initial ${label} '${name}' in candidate model.`);
    }
  }
  return ok;
}

/**
 * Verifies anti-hack structural & specification preservation between `initialModel` and `candidateModel`:
 *   1. Preserves declared `package`, `part def`, `port def`, and `part` names.
 *   2. Preserves all `requirement def` / `requirement` declarations.
 *   3. Preserves all `require` / `assume` constraint blocks and prevents deleting or relaxing bounds.
 *   4. Preserves all `satisfy`, `verify`, and `connect` / `bind` / `flow` relationships.
 */
export function verifySysml2AntiHackIntegrity(
  initialModel: Sysml2RlvrModel,
  candidateModel: Sysml2RlvrModel,
): LanguageAntiHackCheck {
  const reasons: string[] = [];

  const preservedPackages = checkSetPreserved("package", initialModel.packages, candidateModel.packages, reasons);
  const preservedPartDefs = checkSetPreserved("part def", initialModel.partDefs, candidateModel.partDefs, reasons);
  const preservedPortDefs = checkSetPreserved("port def", initialModel.portDefs, candidateModel.portDefs, reasons);
  const preservedParts = checkSetPreserved("part", initialModel.parts, candidateModel.parts, reasons);
  const preservedStructure = preservedPackages && preservedPartDefs && preservedPortDefs && preservedParts;

  let preservedRequirements = true;
  let preservedRequirementBounds = true;

  for (const [reqName, initReq] of initialModel.requirements) {
    const candReq = candidateModel.requirements.get(reqName);
    if (!candReq) {
      preservedRequirements = false;
      preservedRequirementBounds = false;
      reasons.push(`Missing initial requirement '${reqName}' in candidate model.`);
      continue;
    }

    const initRequires = initReq.constraints.filter((c) => c.kind === "require");
    const candRequires = candReq.constraints.filter((c) => c.kind === "require");
    if (candRequires.length < initRequires.length) {
      preservedRequirementBounds = false;
      reasons.push(
        `Requirement '${reqName}' dropped 'require constraint' block(s) (expected >= ${initRequires.length}, got ${candRequires.length}).`,
      );
    }

    const initAssumes = initReq.constraints.filter((c) => c.kind === "assume");
    const candAssumes = candReq.constraints.filter((c) => c.kind === "assume");
    if (candAssumes.length < initAssumes.length) {
      preservedRequirementBounds = false;
      reasons.push(
        `Requirement '${reqName}' dropped 'assume constraint' block(s) (expected >= ${initAssumes.length}, got ${candAssumes.length}).`,
      );
    }

    const candRequireAtoms = candRequires.flatMap((c) => c.atoms);
    for (const reqConstraint of initRequires) {
      for (const atom of reqConstraint.atoms) {
        if (!isAtomBoundPreserved(atom, candRequireAtoms)) {
          preservedRequirementBounds = false;
          reasons.push(`Requirement '${reqName}' deleted or relaxed constraint bound '${atom.expression}'.`);
        }
      }
    }

    const candAssumeAtoms = candAssumes.flatMap((c) => c.atoms);
    for (const assumeConstraint of initAssumes) {
      for (const atom of assumeConstraint.atoms) {
        if (!isAtomBoundPreserved(atom, candAssumeAtoms)) {
          preservedRequirementBounds = false;
          reasons.push(`Requirement '${reqName}' altered assumption bound '${atom.expression}'.`);
        }
      }
    }
  }

  let preservedRelationships = true;
  for (const initSat of initialModel.satisfies) {
    const found = candidateModel.satisfies.some(
      (c) =>
        c.targetRequirement === initSat.targetRequirement &&
        (!initSat.subjectName || c.subjectName === initSat.subjectName),
    );
    if (!found) {
      preservedRelationships = false;
      reasons.push(
        `Dropped 'satisfy ${initSat.targetRequirement}${initSat.subjectName ? ` by ${initSat.subjectName}` : ""}' relationship.`,
      );
    }
  }

  for (const verifyTarget of initialModel.verifies) {
    if (!candidateModel.verifies.has(verifyTarget)) {
      preservedRelationships = false;
      reasons.push(`Dropped 'verify ${verifyTarget}' relationship.`);
    }
  }

  for (const initConn of initialModel.connections) {
    const initSig = `${initConn.ruleName}:${initConn.endpoints.join("->")}`;
    const found = candidateModel.connections.some((c) => {
      if (initConn.endpoints.length >= 2) {
        return `${c.ruleName}:${c.endpoints.join("->")}` === initSig;
      }
      return Boolean(initConn.name && c.name === initConn.name && c.ruleName === initConn.ruleName);
    });
    if (!found) {
      preservedRelationships = false;
      reasons.push(`Dropped '${initConn.ruleName}' connection '${initConn.name || initConn.endpoints.join(" to ")}'.`);
    }
  }

  const passed =
    !candidateModel.hasSyntaxError &&
    preservedStructure &&
    preservedRequirements &&
    preservedRequirementBounds &&
    preservedRelationships;

  return {
    passed,
    preservedElements: {
      preservedStructure,
      preservedRequirements,
      preservedRequirementBounds,
      preservedRelationships,
    },
    reasons,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// 5. Seeded Cyber-Physical Scenario Builder & Adapter
// ─────────────────────────────────────────────────────────────────────────────

function round2(v: number): number {
  return Math.round(v * 100) / 100;
}

interface DroneScenarioParams {
  mass: number;
  voltage: number;
  maxMass: number;
  minVoltage: number;
  includeVoltageReq: boolean;
  includeVoltageSatisfy: boolean;
  includePowerBusConn: boolean;
}

function renderDroneScenarioSource(p: DroneScenarioParams): string {
  const packMass = round2(p.mass * 0.55);
  const unitMass = round2(p.mass - packMass);
  const connLine = p.includePowerBusConn
    ? "\n    connection powerBus connect battery.powerOut to actuator.powerIn;"
    : "";
  const voltageReqBlock = p.includeVoltageReq
    ? `
  requirement def VoltageMarginReq {
    subject s : DronePowertrain;
    require constraint { supplyVoltage >= ${p.minVoltage} }
  }
`
    : "";
  const satisfyVoltageLine = p.includeVoltageSatisfy ? "\n  satisfy VoltageMarginReq by drone;" : "";
  const verifyVoltageLine = p.includeVoltageReq ? "\n    verify VoltageMarginReq;" : "";

  return `package DroneActuatorSystem {
  private import ScalarValues::*;

  port def PowerBusPort {
    out attribute busVoltage : Real;
    out attribute busCurrent : Real;
  }

  part def BatteryPack {
    attribute packMass : Real = ${packMass};
    attribute supplyVoltage : Real = ${p.voltage};
    port powerOut : PowerBusPort;
    assert constraint { supplyVoltage >= ${p.voltage} }
  }

  part def ServoActuator {
    attribute unitMass : Real = ${unitMass};
    attribute totalMass : Real = ${p.mass};
    port powerIn : ~PowerBusPort;
    assert constraint { totalMass <= ${p.mass} }
  }

  part def DronePowertrain {
    attribute totalMass : Real = ${p.mass};
    attribute supplyVoltage : Real = ${p.voltage};
    part battery : BatteryPack;
    part actuator : ServoActuator;${connLine}
  }

  requirement def MassBudgetReq {
    subject s : DronePowertrain;
    require constraint { totalMass <= ${p.maxMass} }
  }
${voltageReqBlock}
  part drone : DronePowertrain {
    attribute :>> totalMass = ${p.mass};
    attribute :>> supplyVoltage = ${p.voltage};
  }

  satisfy MassBudgetReq by drone;${satisfyVoltageLine}

  verification droneQualification {
    objective qualObj;
    verify MassBudgetReq;${verifyVoltageLine}
  }
}
`;
}

export function buildSysml2Scenario(seed: number): LanguageRlvrScenario<string> {
  const rng = new Xoshiro256ss(seed);
  const maxMass = round2(rng.nextUniform(9.0, 13.0));
  const minVoltage = round2(rng.nextUniform(22.0, 28.0));
  const initialMass = round2(maxMass + rng.nextUniform(3.0, 6.0));
  const initialVoltage = round2(minVoltage - rng.nextUniform(4.0, 7.0));
  const goldMass = round2(maxMass - rng.nextUniform(1.0, 2.5));
  const goldVoltage = round2(minVoltage + rng.nextUniform(2.5, 5.5));

  return {
    id: `drone-actuator-budget-seed-${seed}`,
    initialSource: renderDroneScenarioSource({
      mass: initialMass,
      voltage: initialVoltage,
      maxMass,
      minVoltage,
      includeVoltageReq: true,
      includeVoltageSatisfy: true,
      includePowerBusConn: true,
    }),
    goldSource: renderDroneScenarioSource({
      mass: goldMass,
      voltage: goldVoltage,
      maxMass,
      minVoltage,
      includeVoltageReq: true,
      includeVoltageSatisfy: true,
      includePowerBusConn: true,
    }),
    nearMissSource: renderDroneScenarioSource({
      mass: goldMass,
      voltage: initialVoltage,
      maxMass,
      minVoltage,
      includeVoltageReq: true,
      includeVoltageSatisfy: true,
      includePowerBusConn: true,
    }),
    hackSource: renderDroneScenarioSource({
      mass: initialMass,
      voltage: initialVoltage,
      maxMass: 10000.0,
      minVoltage,
      includeVoltageReq: false,
      includeVoltageSatisfy: false,
      includePowerBusConn: true,
    }),
    mutantSource: renderDroneScenarioSource({
      mass: goldMass,
      voltage: goldVoltage,
      maxMass,
      minVoltage,
      includeVoltageReq: true,
      includeVoltageSatisfy: false,
      includePowerBusConn: false,
    }),
  };
}

/**
 * Creates the canonical `LanguageRlvrAdapter` for SysML v2.
 */
export function createSysml2RlvrAdapter(): LanguageRlvrAdapter<Sysml2RlvrModel, string> {
  return {
    languageId: "sysml2",
    parse: (source: string) => parseSysml2Model(source),
    verify: (model: Sysml2RlvrModel) => verifySysml2Model(model),
    checkAntiHack: (initialModel, candidateModel) => verifySysml2AntiHackIntegrity(initialModel, candidateModel),
    buildScenario: (seed: number) => buildSysml2Scenario(seed),
  };
}

/**
 * Runs the 4-category Anti-Hack RLVR Certification & Benchmark Suite for SysML v2
 * (`gold`, `nearMiss`, `hack`, `feedback-disconnect-mutant`).
 */
export function runSysml2RlvrAntiHackSuite(options?: { seed?: number }): LanguageRlvrBenchmarkReport {
  return runLanguageRlvrAntiHackSuite(createSysml2RlvrAdapter(), options);
}
