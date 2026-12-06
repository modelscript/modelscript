// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/runtime — Digital Thread What-If Analysis & Sensitivity Engine.
 *
 * Previews cross-domain impact of hypothetical parameter edits without mutating
 * caller workspace files, evaluates requirement margin flips (`PASS_TO_FAIL` /
 * `FAIL_TO_PASS`), and computes finite-difference parameter sensitivities.
 */

import { parseSysmlRequirements, type ConstraintExprAst, type SysmlRequirement } from "../formal/requirement_binder.js";
import { maskCommentsPreservingOffsets, parseModelicaCst, parseSysml2Cst } from "./cst-polyglot-adapters.js";
import {
  evaluateGenericDigitalThread,
  type GenericDigitalThreadOptions,
  type GenericDigitalThreadResult,
  type GenericSuggestedEdit,
  type GenericWorkspaceFile,
} from "./generic_digital_thread.js";

export interface WhatIfRequirementImpact {
  requirementId: string;
  targetAttribute: string;
  beforePassed: boolean;
  afterPassed: boolean;
  flipped: "PASS_TO_FAIL" | "FAIL_TO_PASS" | "UNCHANGED";
  marginBefore: number;
  marginAfter: number;
}

export interface WhatIfPreviewResult {
  paramFqn: string;
  oldValue: number;
  newValue: number;
  impactedFiles: string[];
  impactedLinks: Array<{
    label: string;
    beforeStatus: string;
    afterStatus: string;
    newValueFormatted: string;
  }>;
  requirementImpacts: WhatIfRequirementImpact[];
  suggestedEdits: GenericSuggestedEdit[];
}

export interface ParamSensitivity {
  paramFqn: string;
  requirementId: string;
  targetAttribute: string;
  dMarginDParam: number;
  unit: string;
  summary: string;
}

interface LocatedParameter {
  fqn: string;
  value: number;
  unit: string;
  valueStart?: number | undefined;
  valueEnd?: number | undefined;
}

interface EvaluatedRequirementRecord {
  key: string;
  fileIndex: number;
  fileName: string;
  requirementId: string;
  targetAttribute: string;
  passed: boolean;
  margin: number;
}

const NUMERIC_PREFIX_RE = /^(\s*)(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/;

function cloneWorkspaceFiles(files: GenericWorkspaceFile[]): GenericWorkspaceFile[] {
  return files.map((file) => ({
    ...file,
    ...(file.theoryConstraints
      ? {
          theoryConstraints: {
            ...file.theoryConstraints,
            ...(file.theoryConstraints.parameters
              ? { parameters: file.theoryConstraints.parameters.map((p) => ({ ...p })) }
              : {}),
            ...(file.theoryConstraints.equations
              ? { equations: file.theoryConstraints.equations.map((e) => ({ ...e })) }
              : {}),
            ...(file.theoryConstraints.ports ? { ports: file.theoryConstraints.ports.map((p) => ({ ...p })) } : {}),
          },
        }
      : {}),
  }));
}

function inferLang(file: GenericWorkspaceFile, artifactLang?: string): string {
  if (artifactLang) return artifactLang.toLowerCase();
  if (file.lang) return file.lang.toLowerCase();
  const lower = file.fileName.toLowerCase();
  if (lower.endsWith(".mo")) return "modelica";
  if (lower.endsWith(".sysml") || lower.endsWith(".kerml")) return "sysml";
  if (lower.endsWith(".scad")) return "scad";
  return "unknown";
}

function shortParamName(name: string): string {
  const idxDot = name.lastIndexOf(".");
  const idxColon = name.lastIndexOf("::");
  const cut = Math.max(idxDot >= 0 ? idxDot + 1 : 0, idxColon >= 0 ? idxColon + 2 : 0);
  return name.slice(cut);
}

function numericSpanFromRange(
  content: string,
  start: number | undefined,
  end: number | undefined,
): { start: number; end: number; value: number } | undefined {
  if (start === undefined || end === undefined || start < 0 || end < start) return undefined;
  const slice = content.slice(start, end);
  const m = NUMERIC_PREFIX_RE.exec(slice);
  if (!m) return undefined;
  const numStart = start + m[1]!.length;
  const numEnd = numStart + m[2]!.length;
  const parsed = Number.parseFloat(m[2]!);
  if (!Number.isFinite(parsed)) return undefined;
  return { start: numStart, end: numEnd, value: parsed };
}

function findCommentMaskedAssignment(
  content: string,
  paramName: string,
): { start: number; end: number; value: number } | undefined {
  const short = shortParamName(paramName);
  const masked = maskCommentsPreservingOffsets(content);
  const lines = masked.split("\n");
  let offset = 0;

  for (const line of lines) {
    let eqIdx = -1;
    for (let i = 0; i < line.length; i++) {
      if (
        line[i] === "=" &&
        line[i - 1] !== "<" &&
        line[i - 1] !== ">" &&
        line[i - 1] !== "!" &&
        line[i - 1] !== "=" &&
        line[i + 1] !== "="
      ) {
        eqIdx = i;
        break;
      }
    }

    if (eqIdx > 0) {
      const lhsToken = line.slice(0, eqIdx).trim().split(/\s+/).pop() ?? "";
      if (lhsToken === paramName || lhsToken === short) {
        const afterEq = line.slice(eqIdx + 1);
        const m = NUMERIC_PREFIX_RE.exec(afterEq);
        if (m) {
          const numStart = offset + eqIdx + 1 + m[1]!.length;
          const numEnd = numStart + m[2]!.length;
          const val = Number.parseFloat(m[2]!);
          if (Number.isFinite(val)) {
            return { start: numStart, end: numEnd, value: val };
          }
        }
      }
    }

    offset += line.length + 1;
  }

  return undefined;
}

function locateParameterInFile(
  file: GenericWorkspaceFile,
  fileIndex: number,
  paramName: string,
  beforeRes: GenericDigitalThreadResult,
): LocatedParameter {
  const art = beforeRes.artifacts[fileIndex];
  const lang = inferLang(file, art?.lang);
  const namespaceFqn = art?.namespaceFqn ?? file.namespaceFqn ?? file.fileName;
  const short = shortParamName(paramName);

  let foundFqn: string | undefined;
  let foundValue: number | undefined;
  let foundUnit = "";
  let valueStart: number | undefined;
  let valueEnd: number | undefined;

  // 1. Check explicit theoryConstraints parameters if supplied
  if (file.theoryConstraints?.parameters) {
    const tcParam = file.theoryConstraints.parameters.find(
      (p) => p.name === paramName || p.fqn === paramName || shortParamName(p.name) === short,
    );
    if (tcParam) {
      foundFqn = tcParam.fqn;
      foundValue = tcParam.value;
      foundUnit = tcParam.unit;
      const span = numericSpanFromRange(file.content, tcParam.valueStart, tcParam.valueEnd);
      if (span) {
        valueStart = span.start;
        valueEnd = span.end;
      }
    }
  }

  // 2. Language-specific CST lookup for exact value spans
  if (valueStart === undefined && lang === "modelica") {
    const cst = parseModelicaCst(file.content);
    const comp = cst.components.find((c) => c.name === paramName || c.name === short);
    if (comp) {
      foundFqn = foundFqn ?? `${namespaceFqn}.${comp.name}`;
      foundUnit = foundUnit || (comp.modifications["unit"]?.replace(/^"|"$/g, "") ?? "");
      const span = numericSpanFromRange(file.content, comp.bindingSpan?.start, comp.bindingSpan?.end);
      if (span) {
        valueStart = span.start;
        valueEnd = span.end;
        foundValue = foundValue ?? span.value;
      } else if (comp.bindingExpr !== undefined) {
        const parsed = Number.parseFloat(comp.bindingExpr);
        if (Number.isFinite(parsed)) foundValue = foundValue ?? parsed;
      }
    }
  } else if (valueStart === undefined && (lang === "sysml" || lang === "sysml2")) {
    const cst = parseSysml2Cst(file.content);
    for (const part of cst.partDefs) {
      for (const [attrName, rawVal] of Object.entries(part.attributes)) {
        if (attrName === paramName || `${part.name}.${attrName}` === paramName || attrName === short) {
          foundFqn = foundFqn ?? `${namespaceFqn}::${part.name}.${attrName}`;
          const bOpen = rawVal.indexOf("[");
          const bClose = rawVal.indexOf("]", bOpen + 1);
          if (!foundUnit && bOpen >= 0 && bClose > bOpen) {
            foundUnit = rawVal.slice(bOpen + 1, bClose).trim();
          }
          const attrSpan = part.attributeSpans?.[attrName];
          const span = numericSpanFromRange(file.content, attrSpan?.valueSpan?.start, attrSpan?.valueSpan?.end);
          if (span) {
            valueStart = span.start;
            valueEnd = span.end;
            foundValue = foundValue ?? span.value;
          } else {
            const parsed = Number.parseFloat(rawVal);
            if (Number.isFinite(parsed)) foundValue = foundValue ?? parsed;
          }
          break;
        }
      }
      if (valueStart !== undefined) break;
    }
  }

  // 3. Comment-masked assignment fallback (SCAD, generic, top-level SysML/SPICE)
  if (valueStart === undefined) {
    const fallback = findCommentMaskedAssignment(file.content, paramName);
    if (fallback) {
      valueStart = fallback.start;
      valueEnd = fallback.end;
      foundValue = foundValue ?? fallback.value;
    }
  }

  // 4. Refine canonical FQN & unit from variableLinks domain bindings
  for (const link of beforeRes.variableLinks) {
    for (const binding of link.domainBindings) {
      const bTail = shortParamName(binding.fqn);
      if (
        (bTail === short || binding.fqn === paramName) &&
        (binding.fqn.startsWith(namespaceFqn) || (art?.domain && binding.domainLabel === art.domain))
      ) {
        if (!foundFqn) foundFqn = binding.fqn;
        if (!foundUnit && link.unit) foundUnit = link.unit;
        if (foundValue === undefined) {
          const parsed = Number.parseFloat(binding.valueText);
          if (Number.isFinite(parsed)) foundValue = parsed;
        }
        break;
      }
    }
  }

  // Extract `@unit: param = unit` hint if still missing
  if (!foundUnit) {
    const unitRe = new RegExp(`@unit:\\s*${short.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*=\\s*([^\\s*;#/]+)`, "i");
    const um = unitRe.exec(file.content);
    if (um?.[1]) foundUnit = um[1].trim();
  }

  if (foundValue === undefined && valueStart === undefined) {
    throw new Error(`Parameter '${paramName}' not found in workspace file '${file.fileName}'.`);
  }

  return {
    fqn: foundFqn ?? `${namespaceFqn}::${short}`,
    value: foundValue ?? 0,
    unit: foundUnit,
    valueStart,
    valueEnd,
  };
}

function applyParameterEditToFile(
  file: GenericWorkspaceFile,
  paramName: string,
  located: LocatedParameter,
  newValue: number,
): GenericWorkspaceFile {
  let newContent = file.content;
  if (located.valueStart !== undefined && located.valueEnd !== undefined) {
    newContent = file.content.slice(0, located.valueStart) + String(newValue) + file.content.slice(located.valueEnd);
  }

  let updatedTheory = file.theoryConstraints;
  if (updatedTheory?.parameters) {
    const short = shortParamName(paramName);
    updatedTheory = {
      ...updatedTheory,
      parameters: updatedTheory.parameters.map((p) =>
        p.name === paramName || p.fqn === paramName || shortParamName(p.name) === short
          ? { ...p, value: newValue, rawValueText: String(newValue) }
          : p,
      ),
    };
  }

  return {
    ...file,
    content: newContent,
    ...(updatedTheory !== undefined ? { theoryConstraints: updatedTheory } : {}),
  };
}

function collectWorkspaceParameterMaps(
  files: GenericWorkspaceFile[],
  evalRes: GenericDigitalThreadResult,
): {
  byTail: Map<string, number>;
  byFqn: Map<string, number>;
  byFileAndTail: Map<number, Map<string, number>>;
} {
  const byTail = new Map<string, number>();
  const byFqn = new Map<string, number>();
  const byFileAndTail = new Map<number, Map<string, number>>();

  const recordParam = (fileIdx: number, fqn: string, tail: string, val: number) => {
    if (!Number.isFinite(val)) return;
    byFqn.set(fqn, val);
    if (!byTail.has(tail)) {
      byTail.set(tail, val);
    }
    let fileMap = byFileAndTail.get(fileIdx);
    if (!fileMap) {
      fileMap = new Map<string, number>();
      byFileAndTail.set(fileIdx, fileMap);
    }
    fileMap.set(tail, val);
    fileMap.set(fqn, val);
  };

  for (let i = 0; i < files.length; i++) {
    const file = files[i]!;
    const art = evalRes.artifacts[i];
    const lang = inferLang(file, art?.lang);
    const ns = art?.namespaceFqn ?? file.namespaceFqn ?? file.fileName;

    if (file.theoryConstraints?.parameters) {
      for (const p of file.theoryConstraints.parameters) {
        recordParam(i, p.fqn, p.name, p.value);
      }
    }

    if (lang === "modelica") {
      const cst = parseModelicaCst(file.content);
      for (const comp of cst.components) {
        if (comp.bindingExpr !== undefined) {
          const v = Number.parseFloat(comp.bindingExpr);
          if (Number.isFinite(v)) {
            recordParam(i, `${ns}.${comp.name}`, comp.name, v);
          }
        }
      }
    } else if (lang === "sysml" || lang === "sysml2") {
      const cst = parseSysml2Cst(file.content);
      for (const part of cst.partDefs) {
        for (const [attrName, rawVal] of Object.entries(part.attributes)) {
          const v = Number.parseFloat(rawVal);
          if (Number.isFinite(v)) {
            recordParam(i, `${ns}::${part.name}.${attrName}`, attrName, v);
            recordParam(i, `${part.name}.${attrName}`, `${part.name}.${attrName}`, v);
          }
        }
      }
    } else {
      const masked = maskCommentsPreservingOffsets(file.content);
      for (const line of masked.split("\n")) {
        const eqIdx = line.indexOf("=");
        if (eqIdx > 0 && line[eqIdx + 1] !== "=") {
          const lhs = line.slice(0, eqIdx).trim().split(/\s+/).pop() ?? "";
          const rhs = line
            .slice(eqIdx + 1)
            .replace(/;.*$/, "")
            .trim();
          const v = Number.parseFloat(rhs);
          if (lhs && /^[A-Za-z_][A-Za-z0-9_.]*$/.test(lhs) && Number.isFinite(v)) {
            recordParam(i, `${ns}::${lhs}`, lhs, v);
          }
        }
      }
    }
  }

  for (const link of evalRes.variableLinks) {
    for (const b of link.domainBindings) {
      const v = Number.parseFloat(b.valueText);
      if (Number.isFinite(v)) {
        if (!byFqn.has(b.fqn)) byFqn.set(b.fqn, v);
        const tail = shortParamName(b.fqn);
        if (!byTail.has(tail)) byTail.set(tail, v);
      }
    }
  }

  for (const d of evalRes.directiveLinks ?? []) {
    if (d.kind !== "@thread" && d.kind !== "annotation(__modelscript.thread)" && d.kind !== "sidecar") {
      continue;
    }
    const srcVal = byFqn.get(d.sourceExpr) ?? byTail.get(shortParamName(d.sourceExpr));
    const dstVal = byFqn.get(d.targetExpr) ?? byTail.get(shortParamName(d.targetExpr));
    const scale = d.transform?.scale ?? 1;
    const offset = d.transform?.offset ?? 0;
    if (srcVal !== undefined && Number.isFinite(srcVal) && dstVal === undefined) {
      const mapped = Math.abs(scale) > 1e-12 ? (srcVal - offset) / scale : srcVal;
      const dstTail = shortParamName(d.targetExpr);
      if (!byFqn.has(d.targetExpr)) byFqn.set(d.targetExpr, mapped);
      if (!byTail.has(dstTail)) byTail.set(dstTail, mapped);
    } else if (dstVal !== undefined && Number.isFinite(dstVal) && srcVal === undefined) {
      const mapped = scale * dstVal + offset;
      const srcTail = shortParamName(d.sourceExpr);
      if (!byFqn.has(d.sourceExpr)) byFqn.set(d.sourceExpr, mapped);
      if (!byTail.has(srcTail)) byTail.set(srcTail, mapped);
    }
  }

  return { byTail, byFqn, byFileAndTail };
}

function resolveLookupValue(name: string, lookup: Map<string, number>): number | undefined {
  if (lookup.has(name)) return lookup.get(name);
  const short = shortParamName(name);
  if (lookup.has(short)) return lookup.get(short);
  for (const [k, v] of lookup.entries()) {
    if (shortParamName(k) === short) return v;
  }
  return undefined;
}

function evaluateConstraintAst(ast: ConstraintExprAst, lookup: Map<string, number>): number {
  switch (ast.kind) {
    case "lit":
      return ast.value;
    case "str":
      return Number.NaN;
    case "var": {
      const val = resolveLookupValue(ast.path, lookup);
      return val !== undefined ? val : Number.NaN;
    }
    case "unary": {
      const inner = evaluateConstraintAst(ast.operand, lookup);
      return ast.op === "-" ? -inner : inner;
    }
    case "bin": {
      const l = evaluateConstraintAst(ast.left, lookup);
      const r = evaluateConstraintAst(ast.right, lookup);
      if (!Number.isFinite(l) || !Number.isFinite(r)) return Number.NaN;
      switch (ast.op) {
        case "+":
          return l + r;
        case "-":
          return l - r;
        case "*":
          return l * r;
        case "/":
          return r === 0 ? Number.NaN : l / r;
        case "^":
          return Math.pow(l, r);
        default:
          return Number.NaN;
      }
    }
    case "call":
      return Number.NaN;
  }
}

function evaluateComparisonMargin(
  actual: number,
  op: "<=" | ">=" | "<" | ">" | "==" | "!=",
  limit: number,
): { passed: boolean; margin: number } {
  switch (op) {
    case "<=":
      return { passed: actual <= limit, margin: limit - actual };
    case "<":
      return { passed: actual < limit, margin: limit - actual };
    case ">=":
      return { passed: actual >= limit, margin: actual - limit };
    case ">":
      return { passed: actual > limit, margin: actual - limit };
    case "==":
      return { passed: Math.abs(actual - limit) <= 1e-9, margin: -Math.abs(actual - limit) };
    case "!=":
      return { passed: Math.abs(actual - limit) > 1e-9, margin: Math.abs(actual - limit) };
  }
}

function evaluateSingleRequirement(
  req: SysmlRequirement,
  fileIndex: number,
  maps: ReturnType<typeof collectWorkspaceParameterMaps>,
): { passed: boolean; margin: number } | undefined {
  const lookup = new Map<string, number>();

  // Lowest precedence: workspace-wide tail & FQN values
  for (const [k, v] of maps.byTail.entries()) lookup.set(k, v);
  for (const [k, v] of maps.byFqn.entries()) lookup.set(k, v);

  // Higher precedence: attributes parsed directly inside the SysML requirement scope
  if (req.attributes) {
    for (const [k, v] of Object.entries(req.attributes)) {
      if (Number.isFinite(v)) lookup.set(k, v);
    }
  }

  // Highest precedence: parameters extracted from the local file itself
  const fileMap = maps.byFileAndTail.get(fileIndex);
  if (fileMap) {
    for (const [k, v] of fileMap.entries()) {
      lookup.set(k, v);
    }
  }

  if (req.constraintAst) {
    const lhsVal = evaluateConstraintAst(req.constraintAst.lhs, lookup);
    const rhsVal = evaluateConstraintAst(req.constraintAst.rhs, lookup);
    if (Number.isFinite(lhsVal) && Number.isFinite(rhsVal)) {
      return evaluateComparisonMargin(lhsVal, req.constraintAst.op, rhsVal);
    }
  }

  if (Number.isFinite(req.limitValue)) {
    const actualVal = resolveLookupValue(req.targetAttribute, lookup);
    if (actualVal !== undefined && Number.isFinite(actualVal)) {
      return evaluateComparisonMargin(actualVal, req.operator, req.limitValue);
    }
  }

  return undefined;
}

function evaluateWorkspaceRequirements(
  files: GenericWorkspaceFile[],
  evalRes: GenericDigitalThreadResult,
): EvaluatedRequirementRecord[] {
  const maps = collectWorkspaceParameterMaps(files, evalRes);
  const records: EvaluatedRequirementRecord[] = [];

  for (let fileIndex = 0; fileIndex < files.length; fileIndex++) {
    const file = files[fileIndex]!;
    const lang = inferLang(file, evalRes.artifacts[fileIndex]?.lang);
    if (lang !== "sysml" && lang !== "sysml2") continue;

    const reqs = parseSysmlRequirements(file.content);
    for (let reqIdx = 0; reqIdx < reqs.length; reqIdx++) {
      const req = reqs[reqIdx]!;
      const res = evaluateSingleRequirement(req, fileIndex, maps);
      if (!res) continue;
      records.push({
        key: `${fileIndex}:${req.id}:${req.targetAttribute}:${reqIdx}`,
        fileIndex,
        fileName: file.fileName,
        requirementId: req.id,
        targetAttribute: req.targetAttribute,
        passed: res.passed,
        margin: res.margin,
      });
    }
  }

  return records;
}

/**
 * Simulates a hypothetical parameter edit across the polyglot digital thread without
 * mutating caller inputs, returning impacted files, link status transitions,
 * requirement margin impacts, and suggested writeback edits.
 */
export function previewThreadWhatIf(
  files: GenericWorkspaceFile[],
  target: { fileIndex: number; paramName: string; newValue: number },
  options?: GenericDigitalThreadOptions,
): WhatIfPreviewResult {
  if (!Number.isInteger(target.fileIndex) || target.fileIndex < 0 || target.fileIndex >= files.length) {
    throw new Error(`Invalid target fileIndex ${target.fileIndex} for workspace with ${files.length} file(s).`);
  }

  const baseFiles = cloneWorkspaceFiles(files);
  const beforeRes = evaluateGenericDigitalThread(baseFiles, options);

  const targetFile = baseFiles[target.fileIndex]!;
  const located = locateParameterInFile(targetFile, target.fileIndex, target.paramName, beforeRes);

  const editedFiles = cloneWorkspaceFiles(baseFiles);
  editedFiles[target.fileIndex] = applyParameterEditToFile(targetFile, target.paramName, located, target.newValue);

  // Pass 1: evaluate edited workspace with authoritative editedFileIndex to collect drift + suggestedEdits + updatedCodes
  const afterDriftRes = evaluateGenericDigitalThread(editedFiles, {
    ...options,
    editedFileIndex: target.fileIndex,
  });

  // Pass 2+: propagate updatedCodes across multi-hop bidirectional/unidirectional chains (bounded by file count)
  const propagatedFiles = cloneWorkspaceFiles(editedFiles);
  const visitedAuthoritative = new Set<number>([target.fileIndex]);
  const allSuggestedEdits: GenericSuggestedEdit[] = [...afterDriftRes.suggestedEdits];
  const seenSuggestedKeys = new Set<string>(
    allSuggestedEdits.map((e) => `${e.fileIndex}:${e.line}:${e.startOffset ?? -1}:${e.endOffset ?? -1}:${e.newText}`),
  );
  const propagationQueue: number[] = [];

  for (let i = 0; i < propagatedFiles.length; i++) {
    const nextCode = afterDriftRes.updatedCodes[i];
    if (nextCode !== undefined && nextCode !== propagatedFiles[i]!.content) {
      propagatedFiles[i] = { ...propagatedFiles[i]!, content: nextCode };
      if (!visitedAuthoritative.has(i)) {
        visitedAuthoritative.add(i);
        propagationQueue.push(i);
      }
    }
  }

  let anyPropagatedChange = propagationQueue.length > 0;
  let stepCount = 0;
  while (propagationQueue.length > 0 && stepCount < propagatedFiles.length) {
    stepCount++;
    const authIdx = propagationQueue.shift()!;
    const hopRes = evaluateGenericDigitalThread(propagatedFiles, {
      ...options,
      editedFileIndex: authIdx,
    });
    for (const edit of hopRes.suggestedEdits) {
      const k = `${edit.fileIndex}:${edit.line}:${edit.startOffset ?? -1}:${edit.endOffset ?? -1}:${edit.newText}`;
      if (!seenSuggestedKeys.has(k)) {
        seenSuggestedKeys.add(k);
        allSuggestedEdits.push(edit);
      }
    }
    for (let i = 0; i < propagatedFiles.length; i++) {
      const nextCode = hopRes.updatedCodes[i];
      if (nextCode !== undefined && nextCode !== propagatedFiles[i]!.content && !visitedAuthoritative.has(i)) {
        propagatedFiles[i] = { ...propagatedFiles[i]!, content: nextCode };
        visitedAuthoritative.add(i);
        propagationQueue.push(i);
        anyPropagatedChange = true;
      }
    }
  }

  const afterPropagatedRes = anyPropagatedChange
    ? evaluateGenericDigitalThread(propagatedFiles, options)
    : afterDriftRes;

  // Evaluate SysML requirements before vs after propagation
  const beforeReqs = evaluateWorkspaceRequirements(baseFiles, beforeRes);
  const afterReqs = evaluateWorkspaceRequirements(propagatedFiles, afterPropagatedRes);
  const afterReqByKey = new Map(afterReqs.map((r) => [r.key, r]));

  const requirementImpacts: WhatIfRequirementImpact[] = [];
  const reqImpactedFiles = new Set<string>();
  for (const beforeReq of beforeReqs) {
    const afterReq = afterReqByKey.get(beforeReq.key);
    if (!afterReq) continue;
    const flipped: WhatIfRequirementImpact["flipped"] =
      beforeReq.passed && !afterReq.passed
        ? "PASS_TO_FAIL"
        : !beforeReq.passed && afterReq.passed
          ? "FAIL_TO_PASS"
          : "UNCHANGED";
    requirementImpacts.push({
      requirementId: beforeReq.requirementId,
      targetAttribute: beforeReq.targetAttribute,
      beforePassed: beforeReq.passed,
      afterPassed: afterReq.passed,
      flipped,
      marginBefore: beforeReq.margin,
      marginAfter: afterReq.margin,
    });
    if (flipped !== "UNCHANGED" || Math.abs(afterReq.margin - beforeReq.margin) > 1e-12) {
      reqImpactedFiles.add(beforeReq.fileName);
    }
  }

  // Compare variableLinks before vs after (drift & propagated)
  const impactedLinks: WhatIfPreviewResult["impactedLinks"] = [];
  const linkKey = (l: GenericDigitalThreadResult["variableLinks"][number]) => `${l.canonicalFqn}|${l.label}`;
  const driftLinkMap = new Map(afterDriftRes.variableLinks.map((l) => [linkKey(l), l]));
  const propLinkMap = new Map(afterPropagatedRes.variableLinks.map((l) => [linkKey(l), l]));

  for (let i = 0; i < beforeRes.variableLinks.length; i++) {
    const beforeLink = beforeRes.variableLinks[i]!;
    const key = linkKey(beforeLink);
    const driftLink = driftLinkMap.get(key) ?? afterDriftRes.variableLinks[i];
    const propLink = propLinkMap.get(key) ?? afterPropagatedRes.variableLinks[i];
    if (!driftLink && !propLink) continue;

    const afterStatus =
      driftLink && driftLink.status !== beforeLink.status
        ? driftLink.status
        : (propLink?.status ?? driftLink?.status ?? beforeLink.status);
    const newValueFormatted =
      propLink && propLink.valueFormatted !== beforeLink.valueFormatted
        ? propLink.valueFormatted
        : (driftLink?.valueFormatted ?? beforeLink.valueFormatted);
    const boundsChanged = Boolean(propLink && propLink.boundsFormatted !== beforeLink.boundsFormatted);

    if (afterStatus !== beforeLink.status || newValueFormatted !== beforeLink.valueFormatted || boundsChanged) {
      impactedLinks.push({
        label: beforeLink.label,
        beforeStatus: beforeLink.status,
        afterStatus,
        newValueFormatted,
      });
    }
  }

  // Determine impacted files deterministically in workspace order
  const suggestedFileIndices = new Set(allSuggestedEdits.map((e) => e.fileIndex));
  const impactedFiles: string[] = [];
  const seenImpactedFiles = new Set<string>();
  for (let i = 0; i < baseFiles.length; i++) {
    const file = baseFiles[i]!;
    const codeUpdated = propagatedFiles[i]!.content !== file.content;
    const hasSuggested = suggestedFileIndices.has(i);
    const hasReqImpact = reqImpactedFiles.has(file.fileName);
    const diagChanged =
      JSON.stringify(beforeRes.artifacts[i]?.diagnostics ?? []) !==
      JSON.stringify(afterDriftRes.artifacts[i]?.diagnostics ?? []);

    if ((codeUpdated || hasSuggested || hasReqImpact || diagChanged) && !seenImpactedFiles.has(file.fileName)) {
      seenImpactedFiles.add(file.fileName);
      impactedFiles.push(file.fileName);
    }
  }

  return {
    paramFqn: located.fqn,
    oldValue: located.value,
    newValue: target.newValue,
    impactedFiles,
    impactedLinks,
    requirementImpacts,
    suggestedEdits: allSuggestedEdits,
  };
}

/**
 * Computes central finite-difference sensitivities `d(margin)/d(param)` for every
 * SysML requirement in the workspace with respect to a target parameter.
 */
export function computeThreadSensitivities(
  files: GenericWorkspaceFile[],
  target: { fileIndex: number; paramName: string },
  options?: GenericDigitalThreadOptions & { stepFraction?: number },
): ParamSensitivity[] {
  if (!Number.isInteger(target.fileIndex) || target.fileIndex < 0 || target.fileIndex >= files.length) {
    throw new Error(`Invalid target fileIndex ${target.fileIndex} for workspace with ${files.length} file(s).`);
  }

  const baseFiles = cloneWorkspaceFiles(files);
  const baseRes = evaluateGenericDigitalThread(baseFiles, options);
  const located = locateParameterInFile(baseFiles[target.fileIndex]!, target.fileIndex, target.paramName, baseRes);

  const stepFraction = options?.stepFraction ?? 0.01;
  const h = Math.max(1e-4, Math.abs(located.value) * stepFraction);

  const plusPreview = previewThreadWhatIf(
    baseFiles,
    { fileIndex: target.fileIndex, paramName: target.paramName, newValue: located.value + h },
    options,
  );
  const minusPreview = previewThreadWhatIf(
    baseFiles,
    { fileIndex: target.fileIndex, paramName: target.paramName, newValue: located.value - h },
    options,
  );

  const minusByReq = new Map<string, WhatIfRequirementImpact>();
  for (const item of minusPreview.requirementImpacts) {
    minusByReq.set(`${item.requirementId}::${item.targetAttribute}`, item);
  }

  const sensitivities: ParamSensitivity[] = [];
  const unitPrefix = located.unit ? `${located.unit} ` : "";
  const shortName = shortParamName(target.paramName);

  for (const plusItem of plusPreview.requirementImpacts) {
    const minusItem = minusByReq.get(`${plusItem.requirementId}::${plusItem.targetAttribute}`);
    if (!minusItem) continue;

    const rawSlope = (plusItem.marginAfter - minusItem.marginAfter) / (2 * h);
    const dMarginDParam = Number.isFinite(rawSlope) ? Number(rawSlope.toFixed(6)) : 0;
    const formattedSlope = Number(dMarginDParam.toFixed(4));
    const sign = formattedSlope >= 0 ? "+" : "";

    sensitivities.push({
      paramFqn: located.fqn,
      requirementId: plusItem.requirementId,
      targetAttribute: plusItem.targetAttribute,
      dMarginDParam,
      unit: located.unit,
      summary: `+1 ${unitPrefix}${shortName} -> ${sign}${formattedSlope} ${plusItem.requirementId}.${plusItem.targetAttribute} margin`,
    });
  }

  return sensitivities;
}
