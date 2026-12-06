// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Dense integer-interned SWRL body evaluation engine.
 *
 * Compiles `ReasonerState` class memberships and property assertions into
 * dense `Int32Array` adjacency structures and evaluates conjunctive SWRL
 * rule bodies over flat `Int32Array` row buffers without per-row JS object
 * allocations in the join loop.
 */

import type { SWRLAtom, SWRLBuiltInAtom } from "./owl2-types.js";
import { isDifferentInState, type ReasonerState } from "./reasoner-state.js";

/**
 * Bidirectional string-to-integer dictionary for OWL/SWRL IRIs and literals.
 * Index `0` is reserved as the null / unbound sentinel.
 */
export class IntEntityDictionary {
  private strToId: Map<string, number> = new Map<string, number>();
  private idToStr: string[] = [""];

  /** Interns `iri` and returns its positive integer ID (reusing an existing ID if already interned). */
  intern(iri: string): number {
    const existing = this.strToId.get(iri);
    if (existing !== undefined) return existing;
    const id = this.idToStr.length;
    this.idToStr.push(iri);
    this.strToId.set(iri, id);
    return id;
  }

  /** Returns the integer ID for `iri`, or `0` if unseen. */
  getId(iri: string): number {
    return this.strToId.get(iri) ?? 0;
  }

  /** Resolves a positive integer ID back to its string, or `undefined` for `0` / out-of-range IDs. */
  resolve(id: number): string | undefined {
    if (id <= 0 || id >= this.idToStr.length) return undefined;
    return this.idToStr[id];
  }

  /** Count of interned entities (excluding sentinel index `0`). */
  get size(): number {
    return this.idToStr.length - 1;
  }
}

/** Dense integer-indexed snapshot of a `ReasonerState` for fast SWRL conjunctive joins. */
export interface CompiledIntSwrlIndex {
  dict: IntEntityDictionary;
  classToInds: Map<number, Int32Array>;
  indToClasses: Map<number, Set<number>>;
  propBySubj: Map<number, Map<number, Int32Array>>;
  propByObj: Map<number, Map<number, Int32Array>>;
  propEdges: Map<number, Int32Array>;
  dataPropBySubj: Map<number, Map<number, string[]>>;
  dataPropEdges: Map<number, Array<{ s: number; v: string }>>;
  state: ReasonerState;
}

function setToInt32Array(set: ReadonlySet<number>): Int32Array {
  const arr = new Int32Array(set.size);
  let i = 0;
  for (const v of set) {
    arr[i] = v;
    i++;
  }
  return arr;
}

function int32ArrayContains(arr: Int32Array, target: number): boolean {
  for (let i = 0; i < arr.length; i++) {
    if (arr[i] === target) return true;
  }
  return false;
}

/**
 * Compiles `state`'s class memberships, object properties, and data properties
 * into dense `Int32Array` adjacency structures backed by an `IntEntityDictionary`.
 */
export function compileIntSwrlIndex(state: ReasonerState): CompiledIntSwrlIndex {
  const dict = new IntEntityDictionary();
  const tempClassToInds = new Map<number, Set<number>>();
  const indToClasses = new Map<number, Set<number>>();

  for (const [clsIri, indSet] of state.classToIndividuals) {
    const clsId = dict.intern(clsIri);
    let clsInds = tempClassToInds.get(clsId);
    if (!clsInds) {
      clsInds = new Set<number>();
      tempClassToInds.set(clsId, clsInds);
    }
    for (const indIri of indSet) {
      const indId = dict.intern(indIri);
      clsInds.add(indId);
      let indClss = indToClasses.get(indId);
      if (!indClss) {
        indClss = new Set<number>();
        indToClasses.set(indId, indClss);
      }
      indClss.add(clsId);
    }
  }

  for (const [indIri, clsSet] of state.individualTypes) {
    const indId = dict.intern(indIri);
    let indClss = indToClasses.get(indId);
    if (!indClss) {
      indClss = new Set<number>();
      indToClasses.set(indId, indClss);
    }
    for (const clsIri of clsSet) {
      const clsId = dict.intern(clsIri);
      indClss.add(clsId);
      let clsInds = tempClassToInds.get(clsId);
      if (!clsInds) {
        clsInds = new Set<number>();
        tempClassToInds.set(clsId, clsInds);
      }
      clsInds.add(indId);
    }
  }

  const classToInds = new Map<number, Int32Array>();
  for (const [clsId, indSet] of tempClassToInds) {
    classToInds.set(clsId, setToInt32Array(indSet));
  }

  const propBySubj = new Map<number, Map<number, Int32Array>>();
  for (const [propIri, bySubj] of state.objectPropBySubj) {
    const propId = dict.intern(propIri);
    const subjMap = new Map<number, Int32Array>();
    for (const [subjIri, objSet] of bySubj) {
      const subjId = dict.intern(subjIri);
      const arr = new Int32Array(objSet.size);
      let i = 0;
      for (const objIri of objSet) {
        arr[i] = dict.intern(objIri);
        i++;
      }
      subjMap.set(subjId, arr);
    }
    propBySubj.set(propId, subjMap);
  }

  const propByObj = new Map<number, Map<number, Int32Array>>();
  for (const [propIri, byObj] of state.objectPropByObj) {
    const propId = dict.intern(propIri);
    const objMap = new Map<number, Int32Array>();
    for (const [objIri, subjSet] of byObj) {
      const objId = dict.intern(objIri);
      const arr = new Int32Array(subjSet.size);
      let i = 0;
      for (const subjIri of subjSet) {
        arr[i] = dict.intern(subjIri);
        i++;
      }
      objMap.set(objId, arr);
    }
    propByObj.set(propId, objMap);
  }

  const propEdges = new Map<number, Int32Array>();
  for (const [propIri, edges] of state.objectPropertyAssertions) {
    const propId = dict.intern(propIri);
    const flat = new Int32Array(edges.length * 2);
    for (let i = 0; i < edges.length; i++) {
      const edge = edges[i];
      if (!edge) continue;
      flat[i * 2] = dict.intern(edge.subjectIri);
      flat[i * 2 + 1] = dict.intern(edge.objectIri);
    }
    propEdges.set(propId, flat);

    // Backfill propBySubj / propByObj if the input state omitted secondary maps.
    if (!propBySubj.has(propId)) {
      const tmpSubj = new Map<number, Set<number>>();
      for (let i = 0; i < flat.length; i += 2) {
        const sId = flat[i] ?? 0;
        const oId = flat[i + 1] ?? 0;
        let sSet = tmpSubj.get(sId);
        if (!sSet) {
          sSet = new Set<number>();
          tmpSubj.set(sId, sSet);
        }
        sSet.add(oId);
      }
      const subjMap = new Map<number, Int32Array>();
      for (const [sId, oSet] of tmpSubj) {
        subjMap.set(sId, setToInt32Array(oSet));
      }
      propBySubj.set(propId, subjMap);
    }
    if (!propByObj.has(propId)) {
      const tmpObj = new Map<number, Set<number>>();
      for (let i = 0; i < flat.length; i += 2) {
        const sId = flat[i] ?? 0;
        const oId = flat[i + 1] ?? 0;
        let oSet = tmpObj.get(oId);
        if (!oSet) {
          oSet = new Set<number>();
          tmpObj.set(oId, oSet);
        }
        oSet.add(sId);
      }
      const objMap = new Map<number, Int32Array>();
      for (const [oId, sSet] of tmpObj) {
        objMap.set(oId, setToInt32Array(sSet));
      }
      propByObj.set(propId, objMap);
    }
  }

  // Backfill propEdges if objectPropBySubj had assertions without objectPropertyAssertions.
  for (const [propId, subjMap] of propBySubj) {
    if (propEdges.has(propId)) continue;
    let count = 0;
    for (const objs of subjMap.values()) count += objs.length;
    const flat = new Int32Array(count * 2);
    let idx = 0;
    for (const [sId, objs] of subjMap) {
      for (let i = 0; i < objs.length; i++) {
        flat[idx] = sId;
        flat[idx + 1] = objs[i] ?? 0;
        idx += 2;
      }
    }
    propEdges.set(propId, flat);
  }

  const dataPropBySubj = new Map<number, Map<number, string[]>>();
  for (const [propIri, bySubj] of state.dataPropBySubj) {
    const propId = dict.intern(propIri);
    const subjMap = new Map<number, string[]>();
    for (const [subjIri, vals] of bySubj) {
      subjMap.set(dict.intern(subjIri), Array.from(vals));
    }
    dataPropBySubj.set(propId, subjMap);
  }

  const dataPropEdges = new Map<number, Array<{ s: number; v: string }>>();
  for (const [propIri, asserts] of state.dataPropertyAssertions) {
    const propId = dict.intern(propIri);
    const list: Array<{ s: number; v: string }> = [];
    for (const a of asserts) {
      list.push({ s: dict.intern(a.subjectIri), v: a.value });
    }
    dataPropEdges.set(propId, list);

    if (!dataPropBySubj.has(propId)) {
      const subjMap = new Map<number, string[]>();
      for (const edge of list) {
        let vals = subjMap.get(edge.s);
        if (!vals) {
          vals = [];
          subjMap.set(edge.s, vals);
        }
        if (!vals.includes(edge.v)) vals.push(edge.v);
      }
      dataPropBySubj.set(propId, subjMap);
    }
  }

  for (const [propId, subjMap] of dataPropBySubj) {
    if (dataPropEdges.has(propId)) continue;
    const list: Array<{ s: number; v: string }> = [];
    for (const [sId, vals] of subjMap) {
      for (const v of vals) {
        list.push({ s: sId, v });
      }
    }
    dataPropEdges.set(propId, list);
  }

  return {
    dict,
    classToInds,
    indToClasses,
    propBySubj,
    propByObj,
    propEdges,
    dataPropBySubj,
    dataPropEdges,
    state,
  };
}

const OUTPUT_FIRST_BUILTINS = new Set([
  "swrlb:add",
  "swrlb:subtract",
  "swrlb:multiply",
  "swrlb:divide",
  "swrlb:stringConcat",
]);

function getBuiltInIoVars(atom: SWRLBuiltInAtom): { inputs: string[]; output: string | null } {
  const args = atom.arguments;
  if (OUTPUT_FIRST_BUILTINS.has(atom.builtInIri) && args.length >= 2) {
    const first = String(args[0]);
    const output = first.startsWith("?") ? first : null;
    const inputs: string[] = [];
    for (let i = 1; i < args.length; i++) {
      const s = String(args[i]);
      if (s.startsWith("?")) inputs.push(s);
    }
    return { inputs, output };
  }
  const inputs: string[] = [];
  for (const arg of args) {
    const s = String(arg);
    if (s.startsWith("?")) inputs.push(s);
  }
  return { inputs, output: null };
}

function estimateAtomSelectivityCostInt(
  index: CompiledIntSwrlIndex,
  atom: SWRLAtom,
  boundVars: ReadonlySet<string>,
): { ready: boolean; cost: number } {
  const dict = index.dict;
  switch (atom.type) {
    case "ClassAtom": {
      const isBound = !atom.argument.startsWith("?") || boundVars.has(atom.argument);
      if (isBound) return { ready: true, cost: 0.5 };
      const cId = dict.getId(atom.classIri);
      const card = cId === 0 ? 0 : (index.classToInds.get(cId)?.length ?? 0);
      return { ready: true, cost: 1 + card };
    }

    case "IndividualPropertyAtom": {
      const sConst = !atom.argument1.startsWith("?");
      const oConst = !atom.argument2.startsWith("?");
      const sBound = sConst || boundVars.has(atom.argument1);
      const oBound = oConst || boundVars.has(atom.argument2);
      if (sBound && oBound) return { ready: true, cost: 0.5 };

      const pId = dict.getId(atom.propertyIri);
      const totalEdges = pId === 0 ? 0 : (index.propEdges.get(pId)?.length ?? 0) >> 1;
      if (sBound) {
        if (sConst) {
          const sId = dict.getId(atom.argument1);
          const deg = pId === 0 || sId === 0 ? 0 : (index.propBySubj.get(pId)?.get(sId)?.length ?? 0);
          return { ready: true, cost: 1 + deg };
        }
        const subjCount = pId === 0 ? 1 : (index.propBySubj.get(pId)?.size ?? 1);
        return { ready: true, cost: 1 + totalEdges / Math.max(1, subjCount) };
      }
      if (oBound) {
        if (oConst) {
          const oId = dict.getId(atom.argument2);
          const deg = pId === 0 || oId === 0 ? 0 : (index.propByObj.get(pId)?.get(oId)?.length ?? 0);
          return { ready: true, cost: 1 + deg };
        }
        const objCount = pId === 0 ? 1 : (index.propByObj.get(pId)?.size ?? 1);
        return { ready: true, cost: 1 + totalEdges / Math.max(1, objCount) };
      }
      return { ready: true, cost: 1 + totalEdges };
    }

    case "DataPropertyAtom": {
      const sConst = !atom.argument1.startsWith("?");
      const vStr = String(atom.argument2);
      const vBound = !vStr.startsWith("?") || boundVars.has(vStr);
      const sBound = sConst || boundVars.has(atom.argument1);
      if (sBound && vBound) return { ready: true, cost: 0.5 };

      const pId = dict.getId(atom.propertyIri);
      const totalAsserts = pId === 0 ? 0 : (index.dataPropEdges.get(pId)?.length ?? 0);
      if (sBound) {
        if (sConst) {
          const sId = dict.getId(atom.argument1);
          const deg = pId === 0 || sId === 0 ? 0 : (index.dataPropBySubj.get(pId)?.get(sId)?.length ?? 0);
          return { ready: true, cost: 1 + deg };
        }
        const subjCount = pId === 0 ? 1 : (index.dataPropBySubj.get(pId)?.size ?? 1);
        return { ready: true, cost: 1 + totalAsserts / Math.max(1, subjCount) };
      }
      return { ready: true, cost: 1 + totalAsserts };
    }

    case "SameIndividualAtom":
    case "DifferentIndividualsAtom": {
      const ready =
        (!atom.argument1.startsWith("?") || boundVars.has(atom.argument1)) &&
        (!atom.argument2.startsWith("?") || boundVars.has(atom.argument2));
      return { ready, cost: ready ? 0.25 : Number.POSITIVE_INFINITY };
    }

    case "BuiltInAtom": {
      const { inputs } = getBuiltInIoVars(atom);
      const ready = inputs.every((v) => boundVars.has(v));
      return { ready, cost: ready ? 0.25 : Number.POSITIVE_INFINITY };
    }
  }
}

function recordBoundVarsFromAtom(atom: SWRLAtom, boundVars: Set<string>): void {
  switch (atom.type) {
    case "ClassAtom":
      if (atom.argument.startsWith("?")) boundVars.add(atom.argument);
      break;
    case "IndividualPropertyAtom":
      if (atom.argument1.startsWith("?")) boundVars.add(atom.argument1);
      if (atom.argument2.startsWith("?")) boundVars.add(atom.argument2);
      break;
    case "DataPropertyAtom": {
      if (atom.argument1.startsWith("?")) boundVars.add(atom.argument1);
      const vStr = String(atom.argument2);
      if (vStr.startsWith("?")) boundVars.add(vStr);
      break;
    }
    case "BuiltInAtom": {
      const { output } = getBuiltInIoVars(atom);
      if (output !== null) boundVars.add(output);
      break;
    }
    case "SameIndividualAtom":
    case "DifferentIndividualsAtom":
      break;
  }
}

function orderSwrlBodyAtomsInt(index: CompiledIntSwrlIndex, body: readonly SWRLAtom[]): SWRLAtom[] {
  const remaining = [...body];
  const ordered: SWRLAtom[] = [];
  const boundVars = new Set<string>();

  while (remaining.length > 0) {
    let bestIdx = 0;
    let bestCost = Number.POSITIVE_INFINITY;
    let bestReady = false;

    for (let i = 0; i < remaining.length; i++) {
      const candidate = remaining[i];
      if (!candidate) continue;
      const { ready, cost } = estimateAtomSelectivityCostInt(index, candidate, boundVars);
      if (ready && (!bestReady || cost < bestCost)) {
        bestIdx = i;
        bestCost = cost;
        bestReady = true;
      }
    }

    const picked = remaining.splice(bestIdx, 1)[0];
    if (picked) {
      ordered.push(picked);
      recordBoundVarsFromAtom(picked, boundVars);
    }
  }

  return ordered;
}

function collectVariables(atoms: readonly SWRLAtom[]): { vars: string[]; varToCol: Map<string, number> } {
  const vars: string[] = [];
  const varToCol = new Map<string, number>();

  const registerVar = (s: string): void => {
    if (s.startsWith("?") && !varToCol.has(s)) {
      varToCol.set(s, vars.length);
      vars.push(s);
    }
  };

  for (const atom of atoms) {
    switch (atom.type) {
      case "ClassAtom":
        registerVar(atom.argument);
        break;
      case "IndividualPropertyAtom":
      case "SameIndividualAtom":
      case "DifferentIndividualsAtom":
        registerVar(atom.argument1);
        registerVar(atom.argument2);
        break;
      case "DataPropertyAtom":
        registerVar(atom.argument1);
        registerVar(String(atom.argument2));
        break;
      case "BuiltInAtom":
        for (const arg of atom.arguments) {
          registerVar(String(arg));
        }
        break;
    }
  }

  return { vars, varToCol };
}

/**
 * Mutable ping-pong `Int32Array` row table used during conjunctive evaluation
 * to avoid allocating intermediate binding objects.
 */
class IntRowBuffer {
  readonly width: number;
  curRows: Int32Array;
  curCap: number;
  curCount: number;
  nextRows: Int32Array;
  nextCap: number;
  nextCount: number;

  constructor(width: number, initialCap = 16) {
    this.width = width;
    this.curCap = initialCap;
    this.nextCap = initialCap;
    const stride = Math.max(1, width);
    this.curRows = new Int32Array(initialCap * stride);
    this.nextRows = new Int32Array(initialCap * stride);
    this.curCount = 1;
    this.nextCount = 0;
  }

  private ensureNextCapacity(): void {
    if (this.nextCount < this.nextCap) return;
    const newCap = this.nextCap * 2;
    const grown = new Int32Array(newCap * this.width);
    grown.set(this.nextRows.subarray(0, this.nextCount * this.width));
    this.nextRows = grown;
    this.nextCap = newCap;
  }

  appendCopy(srcRowIndex: number): void {
    if (this.width === 0) {
      this.nextCount++;
      return;
    }
    this.ensureNextCapacity();
    const w = this.width;
    const srcOff = srcRowIndex * w;
    const dstOff = this.nextCount * w;
    for (let k = 0; k < w; k++) {
      this.nextRows[dstOff + k] = this.curRows[srcOff + k] ?? 0;
    }
    this.nextCount++;
  }

  appendCopyWith1(srcRowIndex: number, col1: number, val1: number): void {
    this.ensureNextCapacity();
    const w = this.width;
    const srcOff = srcRowIndex * w;
    const dstOff = this.nextCount * w;
    for (let k = 0; k < w; k++) {
      this.nextRows[dstOff + k] = this.curRows[srcOff + k] ?? 0;
    }
    this.nextRows[dstOff + col1] = val1;
    this.nextCount++;
  }

  appendCopyWith2(srcRowIndex: number, col1: number, val1: number, col2: number, val2: number): void {
    this.ensureNextCapacity();
    const w = this.width;
    const srcOff = srcRowIndex * w;
    const dstOff = this.nextCount * w;
    for (let k = 0; k < w; k++) {
      this.nextRows[dstOff + k] = this.curRows[srcOff + k] ?? 0;
    }
    this.nextRows[dstOff + col1] = val1;
    this.nextRows[dstOff + col2] = val2;
    this.nextCount++;
  }

  commitStep(): number {
    const tmpRows = this.curRows;
    const tmpCap = this.curCap;
    this.curRows = this.nextRows;
    this.curCap = this.nextCap;
    this.curCount = this.nextCount;
    this.nextRows = tmpRows;
    this.nextCap = tmpCap;
    this.nextCount = 0;
    return this.curCount;
  }

  toCompactArray(): Int32Array {
    if (this.width === 0 || this.curCount === 0) return new Int32Array(0);
    return this.curRows.slice(0, this.curCount * this.width);
  }
}

function sameIndividualRepresentative(state: ReasonerState, ind: string): string {
  const group = state.sameIndividualGroups.get(ind);
  if (!group || group.size === 0) return ind;
  return Array.from(group).sort()[0] ?? ind;
}

function resolveArgStringFromRow(
  dict: IntEntityDictionary,
  varToCol: ReadonlyMap<string, number>,
  rows: Int32Array,
  rowOff: number,
  arg: string,
): string | undefined {
  if (!arg.startsWith("?")) return arg;
  const col = varToCol.get(arg);
  if (col === undefined) return undefined;
  const id = rows[rowOff + col] ?? 0;
  return id !== 0 ? dict.resolve(id) : undefined;
}

function evalBuiltInOnRow(
  dict: IntEntityDictionary,
  varToCol: ReadonlyMap<string, number>,
  buf: IntRowBuffer,
  rowIdx: number,
  atom: SWRLBuiltInAtom,
): void {
  const rowOff = rowIdx * buf.width;

  const resolveNum = (arg: string | number): number => {
    const s = String(arg);
    if (!s.startsWith("?")) return Number(arg);
    const col = varToCol.get(s);
    if (col === undefined) return NaN;
    const id = buf.curRows[rowOff + col] ?? 0;
    if (id === 0) return NaN;
    const resolved = dict.resolve(id);
    return resolved !== undefined ? Number(resolved) : NaN;
  };

  const resolveStr = (arg: string | number): string => {
    const s = String(arg);
    if (!s.startsWith("?")) return s;
    const col = varToCol.get(s);
    if (col === undefined) return "";
    const id = buf.curRows[rowOff + col] ?? 0;
    return id !== 0 ? (dict.resolve(id) ?? "") : "";
  };

  const emitNumericResult = (resArg: string, value: number): void => {
    if (resArg.startsWith("?")) {
      const col = varToCol.get(resArg);
      if (col === undefined) return;
      const boundId = buf.curRows[rowOff + col] ?? 0;
      if (boundId !== 0) {
        const boundStr = dict.resolve(boundId);
        if (boundStr !== undefined && Number(boundStr) === value) {
          buf.appendCopy(rowIdx);
        }
        return;
      }
      const outId = dict.intern(String(value));
      buf.appendCopyWith1(rowIdx, col, outId);
      return;
    }
    if (Number(resArg) === value) {
      buf.appendCopy(rowIdx);
    }
  };

  const args = atom.arguments;
  switch (atom.builtInIri) {
    case "swrlb:add": {
      if (args.length !== 3) return;
      const a0 = args[0];
      const a1 = args[1];
      const a2 = args[2];
      if (a0 === undefined || a1 === undefined || a2 === undefined) return;
      const a = resolveNum(a1);
      const b = resolveNum(a2);
      if (isNaN(a) || isNaN(b)) return;
      emitNumericResult(String(a0), a + b);
      return;
    }

    case "swrlb:subtract": {
      if (args.length !== 3) return;
      const a0 = args[0];
      const a1 = args[1];
      const a2 = args[2];
      if (a0 === undefined || a1 === undefined || a2 === undefined) return;
      const a = resolveNum(a1);
      const b = resolveNum(a2);
      if (isNaN(a) || isNaN(b)) return;
      emitNumericResult(String(a0), a - b);
      return;
    }

    case "swrlb:multiply": {
      if (args.length !== 3) return;
      const a0 = args[0];
      const a1 = args[1];
      const a2 = args[2];
      if (a0 === undefined || a1 === undefined || a2 === undefined) return;
      const a = resolveNum(a1);
      const b = resolveNum(a2);
      if (isNaN(a) || isNaN(b)) return;
      emitNumericResult(String(a0), a * b);
      return;
    }

    case "swrlb:divide": {
      if (args.length !== 3) return;
      const a0 = args[0];
      const a1 = args[1];
      const a2 = args[2];
      if (a0 === undefined || a1 === undefined || a2 === undefined) return;
      const a = resolveNum(a1);
      const b = resolveNum(a2);
      if (isNaN(a) || isNaN(b) || b === 0) return;
      emitNumericResult(String(a0), a / b);
      return;
    }

    case "swrlb:equal": {
      if (args.length !== 2) return;
      const a0 = args[0];
      const a1 = args[1];
      if (a0 === undefined || a1 === undefined) return;
      if (resolveStr(a0) === resolveStr(a1)) {
        buf.appendCopy(rowIdx);
      }
      return;
    }

    case "swrlb:notEqual": {
      if (args.length !== 2) return;
      const a0 = args[0];
      const a1 = args[1];
      if (a0 === undefined || a1 === undefined) return;
      if (resolveStr(a0) !== resolveStr(a1)) {
        buf.appendCopy(rowIdx);
      }
      return;
    }

    case "swrlb:lessThan": {
      if (args.length !== 2) return;
      const a0 = args[0];
      const a1 = args[1];
      if (a0 === undefined || a1 === undefined) return;
      const a = resolveNum(a0);
      const b = resolveNum(a1);
      if (!isNaN(a) && !isNaN(b) && a < b) buf.appendCopy(rowIdx);
      return;
    }

    case "swrlb:lessThanOrEqual": {
      if (args.length !== 2) return;
      const a0 = args[0];
      const a1 = args[1];
      if (a0 === undefined || a1 === undefined) return;
      const a = resolveNum(a0);
      const b = resolveNum(a1);
      if (!isNaN(a) && !isNaN(b) && a <= b) buf.appendCopy(rowIdx);
      return;
    }

    case "swrlb:greaterThan": {
      if (args.length !== 2) return;
      const a0 = args[0];
      const a1 = args[1];
      if (a0 === undefined || a1 === undefined) return;
      const a = resolveNum(a0);
      const b = resolveNum(a1);
      if (!isNaN(a) && !isNaN(b) && a > b) buf.appendCopy(rowIdx);
      return;
    }

    case "swrlb:greaterThanOrEqual": {
      if (args.length !== 2) return;
      const a0 = args[0];
      const a1 = args[1];
      if (a0 === undefined || a1 === undefined) return;
      const a = resolveNum(a0);
      const b = resolveNum(a1);
      if (!isNaN(a) && !isNaN(b) && a >= b) buf.appendCopy(rowIdx);
      return;
    }

    case "swrlb:stringConcat": {
      if (args.length < 2) return;
      const a0 = args[0];
      if (a0 === undefined) return;
      const resArg = String(a0);
      let concatenated = "";
      for (let i = 1; i < args.length; i++) {
        const partArg = args[i];
        if (partArg !== undefined) concatenated += resolveStr(partArg);
      }
      if (resArg.startsWith("?")) {
        const col = varToCol.get(resArg);
        if (col === undefined) return;
        const boundId = buf.curRows[rowOff + col] ?? 0;
        if (boundId !== 0) {
          if (dict.resolve(boundId) === concatenated) {
            buf.appendCopy(rowIdx);
          }
          return;
        }
        const outId = dict.intern(concatenated);
        buf.appendCopyWith1(rowIdx, col, outId);
        return;
      }
      if (resArg === concatenated) {
        buf.appendCopy(rowIdx);
      }
      return;
    }

    default:
      buf.appendCopy(rowIdx);
      return;
  }
}

/**
 * Evaluates a conjunctive SWRL rule body over dense `Int32Array` row buffers
 * using selectivity-ordered joins and zero per-row JS object allocations.
 */
export function evaluateSwrlBodyInt(
  index: CompiledIntSwrlIndex,
  body: readonly SWRLAtom[],
): { vars: string[]; rows: Int32Array; rowCount: number } {
  if (body.length === 0) {
    return { vars: [], rows: new Int32Array(0), rowCount: 1 };
  }

  const orderedBody = body.length > 1 ? orderSwrlBodyAtomsInt(index, body) : body;
  const { vars, varToCol } = collectVariables(orderedBody);
  const width = vars.length;
  const buf = new IntRowBuffer(width);
  const dict = index.dict;

  for (const atom of orderedBody) {
    const rowCount = buf.curCount;
    if (rowCount === 0) break;

    switch (atom.type) {
      case "ClassAtom": {
        const cId = dict.getId(atom.classIri);
        if (cId === 0) {
          buf.nextCount = 0;
          break;
        }
        const arg = atom.argument;
        if (!arg.startsWith("?")) {
          const indId = dict.getId(arg);
          if (indId !== 0 && (index.indToClasses.get(indId)?.has(cId) ?? false)) {
            for (let r = 0; r < rowCount; r++) {
              buf.appendCopy(r);
            }
          }
          break;
        }
        const col = varToCol.get(arg) ?? -1;
        if (col < 0) break;
        const inds = index.classToInds.get(cId);
        for (let r = 0; r < rowCount; r++) {
          const boundId = buf.curRows[r * width + col] ?? 0;
          if (boundId !== 0) {
            if (index.indToClasses.get(boundId)?.has(cId) ?? false) {
              buf.appendCopy(r);
            }
          } else if (inds) {
            for (let i = 0; i < inds.length; i++) {
              const indId = inds[i] ?? 0;
              if (indId !== 0) {
                buf.appendCopyWith1(r, col, indId);
              }
            }
          }
        }
        break;
      }

      case "IndividualPropertyAtom": {
        const pId = dict.getId(atom.propertyIri);
        if (pId === 0) {
          buf.nextCount = 0;
          break;
        }
        const sArg = atom.argument1;
        const oArg = atom.argument2;
        const sIsVar = sArg.startsWith("?");
        const oIsVar = oArg.startsWith("?");
        const sCol = sIsVar ? (varToCol.get(sArg) ?? -1) : -1;
        const oCol = oIsVar ? (varToCol.get(oArg) ?? -1) : -1;
        const sConstId = sIsVar ? 0 : dict.getId(sArg);
        const oConstId = oIsVar ? 0 : dict.getId(oArg);
        if ((!sIsVar && sConstId === 0) || (!oIsVar && oConstId === 0)) {
          buf.nextCount = 0;
          break;
        }

        const bySubj = index.propBySubj.get(pId);
        const byObj = index.propByObj.get(pId);
        const edges = index.propEdges.get(pId);

        for (let r = 0; r < rowCount; r++) {
          const rowOff = r * width;
          const sId = sIsVar ? (buf.curRows[rowOff + sCol] ?? 0) : sConstId;
          const oId = oIsVar ? (buf.curRows[rowOff + oCol] ?? 0) : oConstId;

          if (sId !== 0 && oId !== 0) {
            const objs = bySubj?.get(sId);
            if (objs && int32ArrayContains(objs, oId)) {
              buf.appendCopy(r);
            }
          } else if (sId !== 0 && oIsVar) {
            const objs = bySubj?.get(sId);
            if (objs) {
              for (let i = 0; i < objs.length; i++) {
                const obj = objs[i] ?? 0;
                if (obj !== 0) {
                  buf.appendCopyWith1(r, oCol, obj);
                }
              }
            }
          } else if (oId !== 0 && sIsVar) {
            const subjs = byObj?.get(oId);
            if (subjs) {
              for (let i = 0; i < subjs.length; i++) {
                const subj = subjs[i] ?? 0;
                if (subj !== 0) {
                  buf.appendCopyWith1(r, sCol, subj);
                }
              }
            }
          } else if (sIsVar && oIsVar && edges) {
            const sameVar = sCol === oCol;
            for (let i = 0; i < edges.length; i += 2) {
              const subj = edges[i] ?? 0;
              const obj = edges[i + 1] ?? 0;
              if (subj === 0 || obj === 0) continue;
              if (sameVar && subj !== obj) continue;
              if (sameVar) {
                buf.appendCopyWith1(r, sCol, subj);
              } else {
                buf.appendCopyWith2(r, sCol, subj, oCol, obj);
              }
            }
          }
        }
        break;
      }

      case "DataPropertyAtom": {
        const pId = dict.getId(atom.propertyIri);
        if (pId === 0) {
          buf.nextCount = 0;
          break;
        }
        const sArg = atom.argument1;
        const valArg = String(atom.argument2);
        const sIsVar = sArg.startsWith("?");
        const vIsVar = valArg.startsWith("?");
        const sCol = sIsVar ? (varToCol.get(sArg) ?? -1) : -1;
        const vCol = vIsVar ? (varToCol.get(valArg) ?? -1) : -1;
        const sConstId = sIsVar ? 0 : dict.getId(sArg);
        if (!sIsVar && sConstId === 0) {
          buf.nextCount = 0;
          break;
        }

        const bySubj = index.dataPropBySubj.get(pId);
        const edges = index.dataPropEdges.get(pId);

        for (let r = 0; r < rowCount; r++) {
          const rowOff = r * width;
          const sId = sIsVar ? (buf.curRows[rowOff + sCol] ?? 0) : sConstId;
          const vId = vIsVar ? (buf.curRows[rowOff + vCol] ?? 0) : 0;
          const boundVal = vIsVar ? (vId !== 0 ? dict.resolve(vId) : undefined) : valArg;

          if (sId !== 0 && boundVal !== undefined) {
            const vals = bySubj?.get(sId);
            if (vals && vals.includes(boundVal)) {
              buf.appendCopy(r);
            }
          } else if (sId !== 0 && vIsVar) {
            const vals = bySubj?.get(sId);
            if (vals) {
              for (const val of vals) {
                const valId = dict.intern(val);
                buf.appendCopyWith1(r, vCol, valId);
              }
            }
          } else if (sIsVar && edges) {
            const sameVar = vIsVar && sCol === vCol;
            for (const edge of edges) {
              if (boundVal !== undefined) {
                if (edge.v !== boundVal) continue;
                buf.appendCopyWith1(r, sCol, edge.s);
              } else if (vIsVar) {
                if (sameVar && dict.resolve(edge.s) !== edge.v) continue;
                const valId = dict.intern(edge.v);
                if (sameVar) {
                  buf.appendCopyWith1(r, sCol, edge.s);
                } else {
                  buf.appendCopyWith2(r, sCol, edge.s, vCol, valId);
                }
              }
            }
          }
        }
        break;
      }

      case "SameIndividualAtom": {
        for (let r = 0; r < rowCount; r++) {
          const rowOff = r * width;
          const a1 = resolveArgStringFromRow(dict, varToCol, buf.curRows, rowOff, atom.argument1);
          const a2 = resolveArgStringFromRow(dict, varToCol, buf.curRows, rowOff, atom.argument2);
          if (a1 && a2) {
            if (
              a1 === a2 ||
              sameIndividualRepresentative(index.state, a1) === sameIndividualRepresentative(index.state, a2)
            ) {
              buf.appendCopy(r);
            }
          }
        }
        break;
      }

      case "DifferentIndividualsAtom": {
        for (let r = 0; r < rowCount; r++) {
          const rowOff = r * width;
          const a1 = resolveArgStringFromRow(dict, varToCol, buf.curRows, rowOff, atom.argument1);
          const a2 = resolveArgStringFromRow(dict, varToCol, buf.curRows, rowOff, atom.argument2);
          if (
            a1 &&
            a2 &&
            isDifferentInState(index.state.sameIndividualGroups, index.state.differentIndividualPairs, a1, a2)
          ) {
            buf.appendCopy(r);
          }
        }
        break;
      }

      case "BuiltInAtom": {
        for (let r = 0; r < rowCount; r++) {
          evalBuiltInOnRow(dict, varToCol, buf, r, atom);
        }
        break;
      }
    }

    if (buf.commitStep() === 0) break;
  }

  return {
    vars,
    rows: buf.toCompactArray(),
    rowCount: buf.curCount,
  };
}

/**
 * Evaluates a conjunctive SWRL rule body via `evaluateSwrlBodyInt` and decodes
 * the resulting integer rows into `Record<string, string>[]` bindings for parity
 * with `evaluateSwrlBody`.
 */
export function evaluateSwrlBodyIntAsRecords(
  index: CompiledIntSwrlIndex,
  body: readonly SWRLAtom[],
): Record<string, string>[] {
  const { vars, rows, rowCount } = evaluateSwrlBodyInt(index, body);
  if (rowCount === 0) return [];
  const width = vars.length;
  const results: Record<string, string>[] = [];

  for (let r = 0; r < rowCount; r++) {
    const rec: Record<string, string> = {};
    const base = r * width;
    for (let c = 0; c < width; c++) {
      const varName = vars[c];
      const id = rows[base + c] ?? 0;
      if (varName !== undefined && id !== 0) {
        const resolved = index.dict.resolve(id);
        if (resolved !== undefined) {
          rec[varName] = resolved;
        }
      }
    }
    results.push(rec);
  }

  return results;
}
