// SPDX-License-Identifier: AGPL-3.0-or-later
// OWL/SHACL-style Domain Ontology Consistency Verifier.
// Checks class hierarchy acyclicity, disjointness (with transitive subclass closure),
// property domain/range conformance, SI unit/quantity-dimension compatibility,
// and SHACL minCardinality/maxCardinality constraints.
// Stage-0 compatible: flat SoA arena classes, zero generics, strict unsafe blocks.
import { alloc } from "@modelscript/std/mem/arena";
import { String } from "@modelscript/std/text/string";

export const ONTO_OK: i32 = 0;
export const ONTO_ERR_UNKNOWN_CLASS: i32 = 1;
export const ONTO_ERR_SUBCLASS_CYCLE: i32 = 2;
export const ONTO_ERR_DISJOINT_VIOLATION: i32 = 3;
export const ONTO_ERR_DOMAIN_VIOLATION: i32 = 4;
export const ONTO_ERR_RANGE_VIOLATION: i32 = 5;
export const ONTO_ERR_UNIT_DIM_MISMATCH: i32 = 6;
export const ONTO_ERR_MIN_CARD_VIOLATION: i32 = 7;
export const ONTO_ERR_MAX_CARD_VIOLATION: i32 = 8;
export const ONTO_ERR_UNKNOWN_PROP: i32 = 9;

export class OntologyReport {
  verified: bool;
  errCount: i32;
  warnCount: i32;
  diagCount: i32;
  diagCap: i32;
  diagCodes: i32*;
  diagSubj: i32*;
  diagTarget: i32*;

  constructor() {
    let cap = 32;
    this.verified = true;
    this.errCount = 0;
    this.warnCount = 0;
    this.diagCount = 0;
    this.diagCap = cap;
    unsafe {
      this.diagCodes = alloc((cap as usize) * 4) as i32*;
      this.diagSubj = alloc((cap as usize) * 4) as i32*;
      this.diagTarget = alloc((cap as usize) * 4) as i32*;
    }
  }

  pushErr(code: i32, subj: i32, target: i32): void {
    if (this.diagCount >= this.diagCap) {
      let nc = this.diagCap * 2;
      unsafe {
        let nC = alloc((nc as usize) * 4) as i32*;
        let nS = alloc((nc as usize) * 4) as i32*;
        let nT = alloc((nc as usize) * 4) as i32*;
        for (let i: i32 = 0; i < this.diagCount; i += 1) {
          nC[i] = this.diagCodes[i];
          nS[i] = this.diagSubj[i];
          nT[i] = this.diagTarget[i];
        }
        this.diagCodes = nC;
        this.diagSubj = nS;
        this.diagTarget = nT;
      }
      this.diagCap = nc;
    }
    let idx = this.diagCount;
    unsafe {
      this.diagCodes[idx] = code;
      this.diagSubj[idx] = subj;
      this.diagTarget[idx] = target;
    }
    this.diagCount = idx + 1;
    this.errCount += 1;
    this.verified = false;
  }

  hasCode(code: i32): bool {
    unsafe {
      for (let i: i32 = 0; i < this.diagCount; i += 1) {
        if (this.diagCodes[i] == code) return true;
      }
    }
    return false;
  }
}

export class OntologyChecker {
  // Classes
  classCount: i32;
  classCap: i32;
  classNamePtrs: usize*;
  classNameLens: i32*;

  // subClassOf edges: sub -> sup
  subCount: i32;
  subCap: i32;
  subFrom: i32*;
  subTo: i32*;

  // disjointWith pairs: (a, b) symmetric
  disjCount: i32;
  disjCap: i32;
  disjA: i32*;
  disjB: i32*;

  // Properties with optional domain/range class and 7 SI base exponents
  propCount: i32;
  propCap: i32;
  propDomain: i32*; // -1 unconstrained
  propRange: i32*;  // -1 unconstrained
  propHasUnit: u8*;
  propDim: i32*;    // propId * 7 + expIdx

  // SHACL cardinality shapes on (targetClass, propId)
  shapeCount: i32;
  shapeCap: i32;
  shapeClass: i32*;
  shapeProp: i32*;
  shapeMinCard: i32*;
  shapeMaxCard: i32*; // -1 unbounded

  // Individuals
  indCount: i32;
  indCap: i32;

  // Type assertions (indId, classId)
  typeCount: i32;
  typeCap: i32;
  typeInd: i32*;
  typeClass: i32*;

  // Object property facts (subjId, propId, objId)
  objFactCount: i32;
  objFactCap: i32;
  objSubj: i32*;
  objProp: i32*;
  objVal: i32*;

  // Quantity/unit property facts (subjId, propId, val, 7 SI exponents)
  qtyFactCount: i32;
  qtyFactCap: i32;
  qtySubj: i32*;
  qtyProp: i32*;
  qtyVal: f64*;
  qtyDim: i32*; // factIdx * 7 + expIdx

  constructor() {
    this.classCount = 0;
    this.classCap = 32;
    this.subCount = 0;
    this.subCap = 64;
    this.disjCount = 0;
    this.disjCap = 32;
    this.propCount = 0;
    this.propCap = 32;
    this.shapeCount = 0;
    this.shapeCap = 32;
    this.indCount = 0;
    this.indCap = 64;
    this.typeCount = 0;
    this.typeCap = 128;
    this.objFactCount = 0;
    this.objFactCap = 128;
    this.qtyFactCount = 0;
    this.qtyFactCap = 128;
    unsafe {
      this.classNamePtrs = alloc(32 * 8) as usize*;
      this.classNameLens = alloc(32 * 4) as i32*;
      this.subFrom = alloc(64 * 4) as i32*;
      this.subTo = alloc(64 * 4) as i32*;
      this.disjA = alloc(32 * 4) as i32*;
      this.disjB = alloc(32 * 4) as i32*;
      this.propDomain = alloc(32 * 4) as i32*;
      this.propRange = alloc(32 * 4) as i32*;
      this.propHasUnit = alloc(32) as u8*;
      this.propDim = alloc(32 * 7 * 4) as i32*;
      this.shapeClass = alloc(32 * 4) as i32*;
      this.shapeProp = alloc(32 * 4) as i32*;
      this.shapeMinCard = alloc(32 * 4) as i32*;
      this.shapeMaxCard = alloc(32 * 4) as i32*;
      this.typeInd = alloc(128 * 4) as i32*;
      this.typeClass = alloc(128 * 4) as i32*;
      this.objSubj = alloc(128 * 4) as i32*;
      this.objProp = alloc(128 * 4) as i32*;
      this.objVal = alloc(128 * 4) as i32*;
      this.qtySubj = alloc(128 * 4) as i32*;
      this.qtyProp = alloc(128 * 4) as i32*;
      this.qtyVal = alloc(128 * 8) as f64*;
      this.qtyDim = alloc(128 * 7 * 4) as i32*;
    }
  }

  defineClass(name: String): i32 {
    if (this.classCount >= this.classCap) {
      let nc = this.classCap * 2;
      unsafe {
        let nP = alloc((nc as usize) * 8) as usize*;
        let nL = alloc((nc as usize) * 4) as i32*;
        for (let i: i32 = 0; i < this.classCount; i += 1) {
          nP[i] = this.classNamePtrs[i];
          nL[i] = this.classNameLens[i];
        }
        this.classNamePtrs = nP;
        this.classNameLens = nL;
      }
      this.classCap = nc;
    }
    let cid = this.classCount;
    unsafe {
      this.classNamePtrs[cid] = name.data as usize;
      this.classNameLens[cid] = name.len as i32;
    }
    this.classCount = cid + 1;
    return cid;
  }

  addSubClass(subId: i32, superId: i32): void {
    if (this.subCount >= this.subCap) {
      let nc = this.subCap * 2;
      unsafe {
        let nF = alloc((nc as usize) * 4) as i32*;
        let nT = alloc((nc as usize) * 4) as i32*;
        for (let i: i32 = 0; i < this.subCount; i += 1) {
          nF[i] = this.subFrom[i];
          nT[i] = this.subTo[i];
        }
        this.subFrom = nF;
        this.subTo = nT;
      }
      this.subCap = nc;
    }
    let idx = this.subCount;
    unsafe {
      this.subFrom[idx] = subId;
      this.subTo[idx] = superId;
    }
    this.subCount = idx + 1;
  }

  addDisjoint(classA: i32, classB: i32): void {
    if (this.disjCount >= this.disjCap) {
      let nc = this.disjCap * 2;
      unsafe {
        let nA = alloc((nc as usize) * 4) as i32*;
        let nB = alloc((nc as usize) * 4) as i32*;
        for (let i: i32 = 0; i < this.disjCount; i += 1) {
          nA[i] = this.disjA[i];
          nB[i] = this.disjB[i];
        }
        this.disjA = nA;
        this.disjB = nB;
      }
      this.disjCap = nc;
    }
    let idx = this.disjCount;
    unsafe {
      this.disjA[idx] = classA;
      this.disjB[idx] = classB;
    }
    this.disjCount = idx + 1;
  }

  defineProperty(domainClass: i32, rangeClass: i32): i32 {
    return this.definePropertyWithDim(domainClass, rangeClass, false, 0, 0, 0, 0, 0, 0, 0);
  }

  defineQuantityProperty(
    domainClass: i32,
    m: i32,
    kg: i32,
    s: i32,
    a: i32,
    k: i32,
    mol: i32,
    cd: i32
  ): i32 {
    return this.definePropertyWithDim(domainClass, -1, true, m, kg, s, a, k, mol, cd);
  }

  definePropertyWithDim(
    domainClass: i32,
    rangeClass: i32,
    hasUnit: bool,
    m: i32,
    kg: i32,
    s: i32,
    a: i32,
    k: i32,
    mol: i32,
    cd: i32
  ): i32 {
    if (this.propCount >= this.propCap) {
      let nc = this.propCap * 2;
      unsafe {
        let nD = alloc((nc as usize) * 4) as i32*;
        let nR = alloc((nc as usize) * 4) as i32*;
        let nU = alloc(nc as usize) as u8*;
        let nDm = alloc((nc as usize) * 28) as i32*;
        for (let i: i32 = 0; i < this.propCount; i += 1) {
          nD[i] = this.propDomain[i];
          nR[i] = this.propRange[i];
          nU[i] = this.propHasUnit[i];
        }
        for (let i: i32 = 0; i < this.propCount * 7; i += 1) {
          nDm[i] = this.propDim[i];
        }
        this.propDomain = nD;
        this.propRange = nR;
        this.propHasUnit = nU;
        this.propDim = nDm;
      }
      this.propCap = nc;
    }
    let pid = this.propCount;
    let base = pid * 7;
    unsafe {
      this.propDomain[pid] = domainClass;
      this.propRange[pid] = rangeClass;
      this.propHasUnit[pid] = 1u8 if hasUnit else 0u8;
      this.propDim[base + 0] = m;
      this.propDim[base + 1] = kg;
      this.propDim[base + 2] = s;
      this.propDim[base + 3] = a;
      this.propDim[base + 4] = k;
      this.propDim[base + 5] = mol;
      this.propDim[base + 6] = cd;
    }
    this.propCount = pid + 1;
    return pid;
  }

  addCardinalityShape(targetClass: i32, propId: i32, minCard: i32, maxCard: i32): void {
    if (this.shapeCount >= this.shapeCap) {
      let nc = this.shapeCap * 2;
      unsafe {
        let nC = alloc((nc as usize) * 4) as i32*;
        let nP = alloc((nc as usize) * 4) as i32*;
        let nMn = alloc((nc as usize) * 4) as i32*;
        let nMx = alloc((nc as usize) * 4) as i32*;
        for (let i: i32 = 0; i < this.shapeCount; i += 1) {
          nC[i] = this.shapeClass[i];
          nP[i] = this.shapeProp[i];
          nMn[i] = this.shapeMinCard[i];
          nMx[i] = this.shapeMaxCard[i];
        }
        this.shapeClass = nC;
        this.shapeProp = nP;
        this.shapeMinCard = nMn;
        this.shapeMaxCard = nMx;
      }
      this.shapeCap = nc;
    }
    let idx = this.shapeCount;
    unsafe {
      this.shapeClass[idx] = targetClass;
      this.shapeProp[idx] = propId;
      this.shapeMinCard[idx] = minCard;
      this.shapeMaxCard[idx] = maxCard;
    }
    this.shapeCount = idx + 1;
  }

  defineIndividual(): i32 {
    let id = this.indCount;
    this.indCount = id + 1;
    return id;
  }

  addTypeAssertion(indId: i32, classId: i32): void {
    if (this.typeCount >= this.typeCap) {
      let nc = this.typeCap * 2;
      unsafe {
        let nI = alloc((nc as usize) * 4) as i32*;
        let nC = alloc((nc as usize) * 4) as i32*;
        for (let i: i32 = 0; i < this.typeCount; i += 1) {
          nI[i] = this.typeInd[i];
          nC[i] = this.typeClass[i];
        }
        this.typeInd = nI;
        this.typeClass = nC;
      }
      this.typeCap = nc;
    }
    let idx = this.typeCount;
    unsafe {
      this.typeInd[idx] = indId;
      this.typeClass[idx] = classId;
    }
    this.typeCount = idx + 1;
  }

  addObjFact(subjId: i32, propId: i32, objId: i32): void {
    if (this.objFactCount >= this.objFactCap) {
      let nc = this.objFactCap * 2;
      unsafe {
        let nS = alloc((nc as usize) * 4) as i32*;
        let nP = alloc((nc as usize) * 4) as i32*;
        let nV = alloc((nc as usize) * 4) as i32*;
        for (let i: i32 = 0; i < this.objFactCount; i += 1) {
          nS[i] = this.objSubj[i];
          nP[i] = this.objProp[i];
          nV[i] = this.objVal[i];
        }
        this.objSubj = nS;
        this.objProp = nP;
        this.objVal = nV;
      }
      this.objFactCap = nc;
    }
    let idx = this.objFactCount;
    unsafe {
      this.objSubj[idx] = subjId;
      this.objProp[idx] = propId;
      this.objVal[idx] = objId;
    }
    this.objFactCount = idx + 1;
  }

  addQuantityFact(
    subjId: i32,
    propId: i32,
    val: f64,
    m: i32,
    kg: i32,
    s: i32,
    a: i32,
    k: i32,
    mol: i32,
    cd: i32
  ): void {
    if (this.qtyFactCount >= this.qtyFactCap) {
      let nc = this.qtyFactCap * 2;
      unsafe {
        let nS = alloc((nc as usize) * 4) as i32*;
        let nP = alloc((nc as usize) * 4) as i32*;
        let nV = alloc((nc as usize) * 8) as f64*;
        let nDm = alloc((nc as usize) * 28) as i32*;
        for (let i: i32 = 0; i < this.qtyFactCount; i += 1) {
          nS[i] = this.qtySubj[i];
          nP[i] = this.qtyProp[i];
          nV[i] = this.qtyVal[i];
        }
        for (let i: i32 = 0; i < this.qtyFactCount * 7; i += 1) {
          nDm[i] = this.qtyDim[i];
        }
        this.qtySubj = nS;
        this.qtyProp = nP;
        this.qtyVal = nV;
        this.qtyDim = nDm;
      }
      this.qtyFactCap = nc;
    }
    let idx = this.qtyFactCount;
    let base = idx * 7;
    unsafe {
      this.qtySubj[idx] = subjId;
      this.qtyProp[idx] = propId;
      this.qtyVal[idx] = val;
      this.qtyDim[base + 0] = m;
      this.qtyDim[base + 1] = kg;
      this.qtyDim[base + 2] = s;
      this.qtyDim[base + 3] = a;
      this.qtyDim[base + 4] = k;
      this.qtyDim[base + 5] = mol;
      this.qtyDim[base + 6] = cd;
    }
    this.qtyFactCount = idx + 1;
  }

  // Build transitive reflexive closure matrix [classCount x classCount]
  buildSubClassClosure(): u8* {
    let n = this.classCount;
    let sz = n * n;
    unsafe {
      let mat = alloc((sz if sz > 0 else 1) as usize) as u8*;
      for (let i: i32 = 0; i < sz; i += 1) mat[i] = 0u8;
      for (let i: i32 = 0; i < n; i += 1) mat[i * n + i] = 1u8;
      for (let e: i32 = 0; e < this.subCount; e += 1) {
        let u = this.subFrom[e];
        let v = this.subTo[e];
        if (u >= 0 && u < n && v >= 0 && v < n) {
          mat[u * n + v] = 1u8;
        }
      }
      for (let k: i32 = 0; k < n; k += 1) {
        for (let i: i32 = 0; i < n; i += 1) {
          if (mat[i * n + k] == 0u8) continue;
          for (let j: i32 = 0; j < n; j += 1) {
            if (mat[k * n + j] != 0u8) mat[i * n + j] = 1u8;
          }
        }
      }
      return mat;
    }
  }

  cycleDfs(u: i32, state: u8*): bool {
    unsafe {
      state[u] = 1u8;
      for (let e: i32 = 0; e < this.subCount; e += 1) {
        if (this.subFrom[e] != u) continue;
        let v = this.subTo[e];
        if (v < 0 || v >= this.classCount) continue;
        if (state[v] == 1u8) return true;
        if (state[v] == 0u8 && this.cycleDfs(v, state)) return true;
      }
      state[u] = 2u8;
    }
    return false;
  }

  indIsInstanceOf(indId: i32, classId: i32, closure: u8*): bool {
    let n = this.classCount;
    if (classId < 0 || classId >= n) return false;
    unsafe {
      for (let t: i32 = 0; t < this.typeCount; t += 1) {
        if (this.typeInd[t] != indId) continue;
        let c = this.typeClass[t];
        if (c >= 0 && c < n && closure[c * n + classId] != 0u8) return true;
      }
    }
    return false;
  }

  verify(): OntologyReport {
    let rep = new OntologyReport();
    let n = this.classCount;
    if (n <= 0) return rep;

    unsafe {
      // 1. Subclass cycle detection
      let state = alloc(n as usize) as u8*;
      for (let i: i32 = 0; i < n; i += 1) state[i] = 0u8;
      for (let i: i32 = 0; i < n; i += 1) {
        if (state[i] == 0u8 && this.cycleDfs(i, state)) {
          rep.pushErr(ONTO_ERR_SUBCLASS_CYCLE, i, -1);
          break;
        }
      }

      // 2. Validate subclass edge class IDs
      for (let e: i32 = 0; e < this.subCount; e += 1) {
        if (this.subFrom[e] < 0 || this.subFrom[e] >= n || this.subTo[e] < 0 || this.subTo[e] >= n) {
          rep.pushErr(ONTO_ERR_UNKNOWN_CLASS, this.subFrom[e], this.subTo[e]);
        }
      }

      let closure = this.buildSubClassClosure();

      // 3. Disjointness checks over every individual (including transitive superclasses)
      for (let ind: i32 = 0; ind < this.indCount; ind += 1) {
        for (let d: i32 = 0; d < this.disjCount; d += 1) {
          let ca = this.disjA[d];
          let cb = this.disjB[d];
          if (this.indIsInstanceOf(ind, ca, closure) && this.indIsInstanceOf(ind, cb, closure)) {
            rep.pushErr(ONTO_ERR_DISJOINT_VIOLATION, ind, d);
          }
        }
      }

      // 4. Object property domain & range conformance
      for (let f: i32 = 0; f < this.objFactCount; f += 1) {
        let p = this.objProp[f];
        if (p < 0 || p >= this.propCount) {
          rep.pushErr(ONTO_ERR_UNKNOWN_PROP, this.objSubj[f], p);
          continue;
        }
        let dom = this.propDomain[p];
        if (dom >= 0 && !this.indIsInstanceOf(this.objSubj[f], dom, closure)) {
          rep.pushErr(ONTO_ERR_DOMAIN_VIOLATION, this.objSubj[f], p);
        }
        let rng = this.propRange[p];
        if (rng >= 0 && !this.indIsInstanceOf(this.objVal[f], rng, closure)) {
          rep.pushErr(ONTO_ERR_RANGE_VIOLATION, this.objVal[f], p);
        }
      }

      // 5. Quantity property domain & 7-exponent SI dimension conformance
      for (let f: i32 = 0; f < this.qtyFactCount; f += 1) {
        let p = this.qtyProp[f];
        if (p < 0 || p >= this.propCount) {
          rep.pushErr(ONTO_ERR_UNKNOWN_PROP, this.qtySubj[f], p);
          continue;
        }
        let dom = this.propDomain[p];
        if (dom >= 0 && !this.indIsInstanceOf(this.qtySubj[f], dom, closure)) {
          rep.pushErr(ONTO_ERR_DOMAIN_VIOLATION, this.qtySubj[f], p);
        }
        if (this.propHasUnit[p] != 0u8) {
          let pBase = p * 7;
          let fBase = f * 7;
          let dimOk = true;
          for (let e: i32 = 0; e < 7; e += 1) {
            if (this.propDim[pBase + e] != this.qtyDim[fBase + e]) {
              dimOk = false;
              break;
            }
          }
          if (!dimOk) {
            rep.pushErr(ONTO_ERR_UNIT_DIM_MISMATCH, this.qtySubj[f], p);
          }
        }
      }

      // 6. SHACL cardinality shapes across all instances of targetClass (and subclasses)
      for (let sh: i32 = 0; sh < this.shapeCount; sh += 1) {
        let tc = this.shapeClass[sh];
        let pid = this.shapeProp[sh];
        let minC = this.shapeMinCard[sh];
        let maxC = this.shapeMaxCard[sh];
        for (let ind: i32 = 0; ind < this.indCount; ind += 1) {
          if (!this.indIsInstanceOf(ind, tc, closure)) continue;
          let cnt: i32 = 0;
          for (let f: i32 = 0; f < this.objFactCount; f += 1) {
            if (this.objSubj[f] == ind && this.objProp[f] == pid) cnt += 1;
          }
          for (let f: i32 = 0; f < this.qtyFactCount; f += 1) {
            if (this.qtySubj[f] == ind && this.qtyProp[f] == pid) cnt += 1;
          }
          if (minC > 0 && cnt < minC) {
            rep.pushErr(ONTO_ERR_MIN_CARD_VIOLATION, ind, pid);
          }
          if (maxC >= 0 && cnt > maxC) {
            rep.pushErr(ONTO_ERR_MAX_CARD_VIOLATION, ind, pid);
          }
        }
      }
    }

    return rep;
  }
}
