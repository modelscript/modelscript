// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/pharmml — DDMoRe PharmML XML Parser.
 *
 * Parses PharmML documents into VariabilityModel, ParameterModel,
 * StructuralModel, ObservationModel, and TrialDesign structures.
 */

import type { XmlElement } from "@modelscript/dsl/xml";
import type {
  PharmmlArm,
  PharmmlDocument,
  PharmmlIntervention,
  PharmmlModelDefinition,
  PharmmlObservation,
  PharmmlObservationModel,
  PharmmlParameter,
  PharmmlParameterModel,
  PharmmlRange,
  PharmmlStructuralModel,
  PharmmlTrialDesign,
  PharmmlVariabilityLevel,
  PharmmlVariabilityModel,
  PharmmlVariable,
} from "../types.js";
import { parsePharmmlXmlDocument } from "./wasm-loader.js";

const BUILTIN_IDENTIFIERS = new Set([
  "t",
  "time",
  "pi",
  "e",
  "exp",
  "log",
  "ln",
  "log10",
  "sqrt",
  "abs",
  "pow",
  "sin",
  "cos",
  "tan",
  "min",
  "max",
  "floor",
  "ceil",
  "combinederror1",
  "additiveerror",
  "proportionalerror",
]);

function localName(name: string): string {
  const idx = name.indexOf(":");
  return (idx >= 0 ? name.slice(idx + 1) : name).toLowerCase();
}

function getAttr(elem: XmlElement, ...names: string[]): string | undefined {
  const targets = names.map((n) => n.toLowerCase());
  for (const attr of elem.attributes) {
    const attrLocal = localName(attr.name);
    if (targets.includes(attr.name.toLowerCase()) || targets.includes(attrLocal)) {
      return attr.value;
    }
  }
  return undefined;
}

function findChild(elem: XmlElement, name: string): XmlElement | undefined {
  const target = name.toLowerCase();
  return elem.children.find((c) => localName(c.name) === target);
}

function findChildren(elem: XmlElement, name: string): XmlElement[] {
  const target = name.toLowerCase();
  return elem.children.filter((c) => localName(c.name) === target);
}

function findDescendants(elem: XmlElement, name: string): XmlElement[] {
  const target = name.toLowerCase();
  const out: XmlElement[] = [];
  const visit = (node: XmlElement): void => {
    for (const child of node.children) {
      if (localName(child.name) === target) {
        out.push(child);
      }
      visit(child);
    }
  };
  visit(elem);
  return out;
}

function computeRange(source: string, elem: XmlElement): PharmmlRange {
  let line = 1;
  let col = 1;
  let startLine = 1;
  let startCol = 1;
  let endLine = 1;
  let endCol = 1;

  const start = elem.start;
  const end = elem.end;

  for (let i = 0; i < source.length; i++) {
    if (i === start) {
      startLine = line;
      startCol = col;
    }
    if (i === end) {
      endLine = line;
      endCol = col;
      break;
    }
    if (source[i] === "\n") {
      line++;
      col = 1;
    } else {
      col++;
    }
  }

  return {
    startLine,
    startColumn: startCol,
    endLine: endLine >= startLine ? endLine : startLine,
    endColumn: endCol,
    startOffset: start,
    endOffset: end,
  };
}

function extractInfixIdentifiers(formula: string): string[] {
  const refs: string[] = [];
  const seen = new Set<string>();
  const len = formula.length;
  let i = 0;

  while (i < len) {
    const code = formula.charCodeAt(i);
    const isDigit = code >= 48 && code <= 57;
    if (isDigit || (code === 46 && i + 1 < len && formula.charCodeAt(i + 1) >= 48 && formula.charCodeAt(i + 1) <= 57)) {
      while (
        i < len &&
        ((formula.charCodeAt(i) >= 48 && formula.charCodeAt(i) <= 57) || formula.charCodeAt(i) === 46)
      ) {
        i++;
      }
      if (i < len && (formula.charCodeAt(i) === 101 || formula.charCodeAt(i) === 69)) {
        let expIdx = i + 1;
        if (expIdx < len && (formula.charCodeAt(expIdx) === 43 || formula.charCodeAt(expIdx) === 45)) {
          expIdx++;
        }
        if (expIdx < len && formula.charCodeAt(expIdx) >= 48 && formula.charCodeAt(expIdx) <= 57) {
          i = expIdx;
          while (i < len && formula.charCodeAt(i) >= 48 && formula.charCodeAt(i) <= 57) i++;
        }
      }
      continue;
    }

    const isAlpha = (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95;
    if (isAlpha) {
      const start = i;
      i++;
      while (i < len) {
        const c = formula.charCodeAt(i);
        if ((c >= 65 && c <= 90) || (c >= 97 && c <= 122) || (c >= 48 && c <= 57) || c === 95) {
          i++;
        } else {
          break;
        }
      }
      const ident = formula.slice(start, i);
      if (!BUILTIN_IDENTIFIERS.has(ident.toLowerCase()) && !seen.has(ident)) {
        seen.add(ident);
        refs.push(ident);
      }
      continue;
    }

    i++;
  }

  return refs;
}

function pharmmlExprToInfix(elem: XmlElement, refsOut: Set<string>): string {
  const name = localName(elem.name);

  if (name === "assign" || name === "equation" || name === "math" || name === "initialvalue") {
    if (elem.children.length === 0) {
      const text = elem.text.trim();
      for (const id of extractInfixIdentifiers(text)) {
        refsOut.add(id);
      }
      return text;
    }
    return elem.children.map((c) => pharmmlExprToInfix(c, refsOut)).join(" ");
  }

  if (name === "real" || name === "int" || name === "cn") {
    return elem.text.trim();
  }

  if (name === "true") return "1";
  if (name === "false") return "0";

  if (name === "symbref") {
    const ref = getAttr(elem, "symbIdRef", "symbId", "id") ?? elem.text.trim();
    if (ref) refsOut.add(ref);
    return ref;
  }

  if (name === "ci") {
    const ref = elem.text.trim();
    if (ref && !BUILTIN_IDENTIFIERS.has(ref.toLowerCase())) {
      refsOut.add(ref);
    }
    return ref;
  }

  if (name === "binop") {
    const op = (getAttr(elem, "op") ?? "").toLowerCase();
    const lhs = elem.children[0] ? pharmmlExprToInfix(elem.children[0], refsOut) : "0";
    const rhs = elem.children[1] ? pharmmlExprToInfix(elem.children[1], refsOut) : "0";
    switch (op) {
      case "plus":
        return `(${lhs} + ${rhs})`;
      case "minus":
        return `(${lhs} - ${rhs})`;
      case "times":
        return `(${lhs} * ${rhs})`;
      case "divide":
        return `(${lhs} / ${rhs})`;
      case "power":
        return `(${lhs} ^ ${rhs})`;
      case "logx":
        return `(log(${rhs}) / log(${lhs}))`;
      case "min":
        return `min(${lhs}, ${rhs})`;
      case "max":
        return `max(${lhs}, ${rhs})`;
      default:
        return `(${lhs} ${op || "+"} ${rhs})`;
    }
  }

  if (name === "uniop") {
    const op = (getAttr(elem, "op") ?? "").toLowerCase();
    const arg = elem.children[0] ? pharmmlExprToInfix(elem.children[0], refsOut) : "0";
    if (op === "minus") return `(-${arg})`;
    if (op === "ln") return `log(${arg})`;
    return `${op || "identity"}(${arg})`;
  }

  if (name === "functioncall") {
    const fnRef = findChild(elem, "symbref");
    const fnName = fnRef ? (getAttr(fnRef, "symbIdRef", "symbId") ?? fnRef.text.trim()) : "fn";
    const args = findChildren(elem, "functionargument").map((argElem) => {
      const assign = findChild(argElem, "assign");
      if (assign) return pharmmlExprToInfix(assign, refsOut);
      if (argElem.children.length > 0) return pharmmlExprToInfix(argElem.children[0]!, refsOut);
      return argElem.text.trim();
    });
    return `${fnName}(${args.join(", ")})`;
  }

  if (name === "apply") {
    const opElem = elem.children[0];
    if (!opElem) return "";
    const op = localName(opElem.name);
    const args = elem.children.slice(1).map((c) => pharmmlExprToInfix(c, refsOut));
    switch (op) {
      case "plus":
        return `(${args.join(" + ")})`;
      case "minus":
        return args.length === 1 ? `(-${args[0]})` : `(${args.join(" - ")})`;
      case "times":
        return `(${args.join(" * ")})`;
      case "divide":
        return `(${args[0] ?? "0"} / ${args[1] ?? "1"})`;
      case "power":
        return `(${args[0] ?? "0"} ^ ${args[1] ?? "1"})`;
      case "ln":
        return `log(${args[0] ?? "1"})`;
      default:
        return `${op}(${args.join(", ")})`;
    }
  }

  if (elem.children.length > 0) {
    return elem.children.map((c) => pharmmlExprToInfix(c, refsOut)).join(" ");
  }

  const text = elem.text.trim();
  for (const id of extractInfixIdentifiers(text)) {
    refsOut.add(id);
  }
  return text;
}

function collectTextRecursive(elem: XmlElement): string {
  if (elem.children.length === 0) return elem.text;
  return [elem.text, ...elem.children.map(collectTextRecursive)].join(" ");
}

function parseNumericList(elem: XmlElement | undefined): number[] {
  if (!elem) return [];
  const nums: number[] = [];
  const reals = findDescendants(elem, "real").concat(findDescendants(elem, "int"));
  if (reals.length > 0) {
    for (const r of reals) {
      const n = Number(r.text.trim());
      if (Number.isFinite(n)) nums.push(n);
    }
    return nums;
  }
  const rawText = collectTextRecursive(elem).trim();
  const parts = rawText.split(/[\s,;]+/);
  for (const p of parts) {
    if (!p) continue;
    const n = Number(p);
    if (Number.isFinite(n)) nums.push(n);
  }
  return nums;
}

function parseAssignValue(elem: XmlElement | undefined): {
  value?: number | undefined;
  formula?: string | undefined;
  refs: string[];
} {
  if (!elem) return { refs: [] };
  const refs = new Set<string>();
  const assignElem = localName(elem.name) === "assign" ? elem : (findChild(elem, "assign") ?? elem);
  const formula = pharmmlExprToInfix(assignElem, refs).trim();
  const num = formula.length > 0 ? Number(formula) : NaN;
  return {
    value: Number.isFinite(num) ? num : undefined,
    formula: formula.length > 0 ? formula : undefined,
    refs: Array.from(refs),
  };
}

export function parsePharmml(
  source: string,
  sourceFile?: string,
  options?: { cstTree?: { rootNode?: unknown } | null | undefined },
): PharmmlDocument {
  const xmlDoc = parsePharmmlXmlDocument(source, options?.cstTree);
  if (!xmlDoc.root) {
    throw new Error("Invalid PharmML XML: missing root element.");
  }

  const root = xmlDoc.root;
  const rootTag = localName(root.name);
  if (rootTag !== "pharmml") {
    throw new Error(`Invalid PharmML XML: expected root <PharmML> element, found <${root.name}>.`);
  }

  const writtenVersion = getAttr(root, "writtenVersion", "version") ?? "0.8.1";
  const docName = findChild(root, "name")?.text.trim() || getAttr(root, "name", "id");

  const modelDefElem = findChild(root, "modeldefinition") ?? root;
  const modelDefId = getAttr(modelDefElem, "id", "blkId") ?? docName ?? "PharmmlModel";
  const modelDefName = findChild(modelDefElem, "name")?.text.trim() || docName;

  const variabilityModels: PharmmlVariabilityModel[] = [];
  for (const vmElem of findChildren(modelDefElem, "variabilitymodel")) {
    const id = getAttr(vmElem, "blkId", "id") ?? "vm";
    const type = getAttr(vmElem, "type") ?? "";
    const levels: PharmmlVariabilityLevel[] = [];
    for (const lvElem of findChildren(vmElem, "level")) {
      const lvId = getAttr(lvElem, "symbId", "id") ?? "";
      const referenceLevel = getAttr(lvElem, "referenceLevel");
      const lvType = getAttr(lvElem, "type");
      levels.push({
        id: lvId,
        referenceLevel,
        type: lvType,
        range: computeRange(source, lvElem),
      });
    }
    variabilityModels.push({
      id,
      type,
      levels,
      range: computeRange(source, vmElem),
    });
  }

  const parameterModels: PharmmlParameterModel[] = [];
  for (const pmElem of findChildren(modelDefElem, "parametermodel")) {
    const blkId = getAttr(pmElem, "blkId", "id") ?? "pm";
    const parameters = new Map<string, PharmmlParameter>();

    for (const pElem of findChildren(pmElem, "populationparameter")) {
      const symbId = getAttr(pElem, "symbId", "id") ?? "";
      if (!symbId) continue;
      const assign = findChild(pElem, "assign");
      const parsed = parseAssignValue(assign ?? pElem);
      const attrVal = getAttr(pElem, "value");
      const numericAttr = attrVal !== undefined ? Number(attrVal) : NaN;
      parameters.set(symbId, {
        symbId,
        kind: "population",
        value: parsed.value ?? (Number.isFinite(numericAttr) ? numericAttr : undefined),
        formula: parsed.formula,
        referencedSymbols: parsed.refs,
        units: getAttr(pElem, "units"),
        range: computeRange(source, pElem),
      });
    }

    for (const pElem of findChildren(pmElem, "simpleparameter")) {
      const symbId = getAttr(pElem, "symbId", "id") ?? "";
      if (!symbId) continue;
      const assign = findChild(pElem, "assign");
      const parsed = parseAssignValue(assign ?? pElem);
      const attrVal = getAttr(pElem, "value");
      const numericAttr = attrVal !== undefined ? Number(attrVal) : NaN;
      parameters.set(symbId, {
        symbId,
        kind: "simple",
        value: parsed.value ?? (Number.isFinite(numericAttr) ? numericAttr : undefined),
        formula: parsed.formula,
        referencedSymbols: parsed.refs,
        units: getAttr(pElem, "units"),
        range: computeRange(source, pElem),
      });
    }

    for (const pElem of findChildren(pmElem, "individualparameter")) {
      const symbId = getAttr(pElem, "symbId", "id") ?? "";
      if (!symbId) continue;
      const assign =
        findChild(pElem, "assign") ??
        findDescendants(pElem, "populationvalue")[0] ??
        findDescendants(pElem, "assign")[0];
      const parsed = parseAssignValue(assign);
      const allRefs = new Set<string>(parsed.refs);
      for (const sRef of findDescendants(pElem, "symbref")) {
        const ref = getAttr(sRef, "symbIdRef", "symbId");
        if (ref) allRefs.add(ref);
      }
      const attrVal = getAttr(pElem, "value");
      const numericAttr = attrVal !== undefined ? Number(attrVal) : NaN;
      parameters.set(symbId, {
        symbId,
        kind: "individual",
        value: parsed.value ?? (Number.isFinite(numericAttr) ? numericAttr : undefined),
        formula: parsed.formula,
        referencedSymbols: Array.from(allRefs),
        units: getAttr(pElem, "units"),
        range: computeRange(source, pElem),
      });
    }

    for (const rvElem of findChildren(pmElem, "randomvariable")) {
      const symbId = getAttr(rvElem, "symbId", "id") ?? "";
      if (!symbId) continue;
      const varRefElem = findChild(rvElem, "variabilityreference");
      const varSymbRef = varRefElem ? findChild(varRefElem, "symbref") : undefined;
      const variabilityLevelRef =
        (varSymbRef ? getAttr(varSymbRef, "symbIdRef", "symbId") : undefined) ?? getAttr(rvElem, "variabilityLevel");
      const meanElem = findDescendants(rvElem, "mean")[0];
      const parsedMean = parseAssignValue(meanElem);
      parameters.set(symbId, {
        symbId,
        kind: "random",
        value: parsedMean.value ?? 0.0,
        formula: parsedMean.formula ?? "0",
        referencedSymbols: parsedMean.refs,
        variabilityLevelRef,
        range: computeRange(source, rvElem),
      });
    }

    parameterModels.push({
      blkId,
      parameters,
      range: computeRange(source, pmElem),
    });
  }

  const structuralModels: PharmmlStructuralModel[] = [];
  for (const smElem of findChildren(modelDefElem, "structuralmodel")) {
    const blkId = getAttr(smElem, "blkId", "id") ?? "sm";
    const variables = new Map<string, PharmmlVariable>();
    const derivativeVariables = new Map<string, PharmmlVariable>();

    for (const vElem of findChildren(smElem, "variable")) {
      const symbId = getAttr(vElem, "symbId", "id") ?? "";
      if (!symbId) continue;
      const assign = findChild(vElem, "assign");
      const parsed = parseAssignValue(assign);
      variables.set(symbId, {
        symbId,
        symbolType: getAttr(vElem, "symbolType") ?? "real",
        isDerivative: false,
        formula: parsed.formula,
        referencedSymbols: parsed.refs,
        units: getAttr(vElem, "units"),
        range: computeRange(source, vElem),
      });
    }

    for (const dvElem of findChildren(smElem, "derivativevariable")) {
      const symbId = getAttr(dvElem, "symbId", "id") ?? "";
      if (!symbId) continue;
      const assign = findChild(dvElem, "assign");
      const parsed = parseAssignValue(assign);
      const indVarElem = findChild(dvElem, "independentvariable");
      const indSymb = indVarElem ? findChild(indVarElem, "symbref") : undefined;
      const independentVariable =
        (indSymb ? getAttr(indSymb, "symbIdRef", "symbId") : undefined) ??
        getAttr(dvElem, "independentVariable") ??
        "t";

      const icElem = findChild(dvElem, "initialcondition");
      const ivElem = icElem ? (findChild(icElem, "initialvalue") ?? icElem) : undefined;
      const parsedIc = parseAssignValue(ivElem);

      derivativeVariables.set(symbId, {
        symbId,
        symbolType: getAttr(dvElem, "symbolType") ?? "real",
        isDerivative: true,
        independentVariable,
        initialCondition: parsedIc.value ?? 0.0,
        initialConditionFormula: parsedIc.formula,
        formula: parsed.formula,
        referencedSymbols: parsed.refs,
        units: getAttr(dvElem, "units"),
        range: computeRange(source, dvElem),
      });
    }

    structuralModels.push({
      blkId,
      variables,
      derivativeVariables,
      range: computeRange(source, smElem),
    });
  }

  const observationModels: PharmmlObservationModel[] = [];
  for (const omElem of findChildren(modelDefElem, "observationmodel")) {
    const blkId = getAttr(omElem, "blkId", "id") ?? "om";
    const observations = new Map<string, PharmmlObservation>();

    const stdElems = findDescendants(omElem, "standard").concat(findDescendants(omElem, "observationerror"));
    for (const obsElem of stdElems) {
      const symbId = getAttr(obsElem, "symbId", "id") ?? "";
      if (!symbId) continue;
      const outputElem = findChild(obsElem, "output");
      const outputSymb = outputElem ? findChild(outputElem, "symbref") : undefined;
      const outputRef = outputSymb ? getAttr(outputSymb, "symbIdRef", "symbId") : getAttr(obsElem, "output");

      const errModelElem = findChild(obsElem, "errormodel");
      const parsedErr = parseAssignValue(errModelElem);

      const resErrElem = findChild(obsElem, "residualerror");
      const resSymb = resErrElem ? findChild(resErrElem, "symbref") : undefined;
      const residualErrorRef = resSymb ? getAttr(resSymb, "symbIdRef", "symbId") : undefined;

      const refs = new Set<string>(parsedErr.refs);
      if (outputRef) refs.add(outputRef);
      if (residualErrorRef) refs.add(residualErrorRef);

      observations.set(symbId, {
        symbId,
        type: "continuous",
        outputRef,
        errorModel: parsedErr.formula,
        residualErrorRef,
        referencedSymbols: Array.from(refs),
        range: computeRange(source, obsElem),
      });
    }

    observationModels.push({
      blkId,
      observations,
      range: computeRange(source, omElem),
    });
  }

  let trialDesign: PharmmlTrialDesign | undefined;
  const tdElem = findChild(root, "trialdesign");
  if (tdElem) {
    const interventions = new Map<string, PharmmlIntervention>();
    for (const admElem of findDescendants(tdElem, "administration")) {
      const oid = getAttr(admElem, "oid", "id") ?? `adm_${interventions.size + 1}`;
      const bolus = findChild(admElem, "bolus");
      const infusion = findChild(admElem, "infusion");
      const oral = findChild(admElem, "oral");
      const routeElem = bolus ?? infusion ?? oral ?? admElem;
      const route: PharmmlIntervention["route"] = bolus ? "bolus" : infusion ? "infusion" : oral ? "oral" : "other";

      const doseElem = findChild(routeElem, "doseamount") ?? findChild(admElem, "doseamount");
      const parsedDose = parseAssignValue(doseElem);
      const timesElem = findChild(routeElem, "dosingtimes") ?? findChild(admElem, "dosingtimes");
      const dosingTimes = parseNumericList(timesElem);
      const durElem = findChild(routeElem, "duration");
      const parsedDur = parseAssignValue(durElem);

      const targetElem = findChild(routeElem, "dosetarget") ?? findChild(admElem, "dosetarget");
      const targetSymb = targetElem ? findChild(targetElem, "symbref") : undefined;
      const targetVariable = targetSymb ? getAttr(targetSymb, "symbIdRef", "symbId") : undefined;

      interventions.set(oid, {
        oid,
        route,
        doseAmount: parsedDose.value,
        dosingTimes,
        duration: parsedDur.value,
        targetVariable,
        range: computeRange(source, admElem),
      });
    }

    const arms: PharmmlArm[] = [];
    for (const armElem of findDescendants(tdElem, "arm")) {
      const id = getAttr(armElem, "oid", "id") ?? `arm_${arms.length + 1}`;
      const sizeStr = getAttr(armElem, "size");
      const sizeChild = findChild(armElem, "armsize");
      const parsedSize = sizeStr !== undefined ? Number(sizeStr) : parseAssignValue(sizeChild).value;
      const interventionRefs: string[] = [];
      for (const irElem of findDescendants(armElem, "interventionref")) {
        const ref = getAttr(irElem, "oidRef", "ref");
        if (ref) interventionRefs.push(ref);
      }
      const obsTimes = parseNumericList(findDescendants(armElem, "observationtimes")[0]);
      arms.push({
        id,
        size: parsedSize !== undefined && Number.isFinite(parsedSize) ? parsedSize : undefined,
        interventionRefs,
        observationTimes: obsTimes,
        range: computeRange(source, armElem),
      });
    }

    const globalObsTimes = parseNumericList(findDescendants(tdElem, "observationtimes")[0]);
    trialDesign = {
      arms,
      interventions,
      observationTimes: globalObsTimes,
      range: computeRange(source, tdElem),
    };
  }

  const modelDefinition: PharmmlModelDefinition = {
    id: modelDefId,
    name: modelDefName,
    variabilityModels,
    parameterModels,
    structuralModels,
    observationModels,
    range: computeRange(source, modelDefElem),
  };

  return {
    writtenVersion,
    name: docName,
    modelDefinition,
    trialDesign,
    sourceFile,
  };
}
