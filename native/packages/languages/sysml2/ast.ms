// SPDX-License-Identifier: AGPL-3.0-or-later
// Self-contained AST and traceability graph records for SysML v2 (.sysml / .kerml).
// Stage-0 compatible (zero generics, zero closures, strict unsafe).
import { alloc } from "@modelscript/std/mem/arena";

export enum SysmlElemKind {
  Package = 0,
  PartDef = 1,
  PartUsage = 2,
  PortDef = 3,
  PortUsage = 4,
  Connection = 5,
  RequirementDef = 6,
  RequirementUsage = 7,
  ConstraintDef = 8,
  ConstraintUsage = 9,
  Satisfy = 10,
  Verify = 11,
  VerificationDef = 12,
  VerificationUsage = 13,
  Attribute = 14,
}

export enum SysmlEdgeKind {
  Contains = 0,
  TypedBy = 1,
  Connects = 2,
  Satisfies = 3,
  Verifies = 4,
  Constrains = 5,
}

export class SysmlStringPool {
  count: i32;
  cap: i32;
  offsets: i32*;
  lens: i32*;
  bytes: u8*;
  byteLen: i32;
  byteCap: i32;

  constructor() {
    this.count = 0;
    this.cap = 128;
    this.byteLen = 0;
    this.byteCap = 4096;
    unsafe {
      this.offsets = alloc((this.cap as usize) * 4) as i32*;
      this.lens = alloc((this.cap as usize) * 4) as i32*;
      this.bytes = alloc(this.byteCap as usize) as u8*;
    }
  }

  intern(ptr: usize, len: i32): i32 {
    let n: i32 = len if len > 0 else 0;
    unsafe {
      for (let id: i32 = 0; id < this.count; id += 1) {
        if (this.lens[id] == n) {
          let off: i32 = this.offsets[id];
          let src = ptr as u8*;
          let same: bool = true;
          for (let i: i32 = 0; i < n; i += 1) {
            if (this.bytes[off + i] != src[i]) {
              same = false;
              break;
            }
          }
          if (same) return id;
        }
      }
      if (this.count >= this.cap) {
        let nc: i32 = this.cap * 2;
        let no = alloc((nc as usize) * 4) as i32*;
        let nl = alloc((nc as usize) * 4) as i32*;
        for (let i: i32 = 0; i < this.count; i += 1) {
          no[i] = this.offsets[i];
          nl[i] = this.lens[i];
        }
        this.offsets = no;
        this.lens = nl;
        this.cap = nc;
      }
      if (this.byteLen + n + 1 > this.byteCap) {
        let nbc: i32 = this.byteCap * 2;
        while (nbc < this.byteLen + n + 1) nbc = nbc * 2;
        let nb = alloc(nbc as usize) as u8*;
        for (let i: i32 = 0; i < this.byteLen; i += 1) nb[i] = this.bytes[i];
        this.bytes = nb;
        this.byteCap = nbc;
      }
      let off: i32 = this.byteLen;
      if (ptr != 0 && n > 0) {
        let src = ptr as u8*;
        for (let i: i32 = 0; i < n; i += 1) this.bytes[off + i] = src[i];
      }
      this.bytes[off + n] = 0u8;
      this.byteLen = off + n + 1;
      let id: i32 = this.count;
      this.offsets[id] = off;
      this.lens[id] = n;
      this.count = id + 1;
      return id;
    }
  }

  internLit(lit: u8*): i32 {
    let n: i32 = 0;
    unsafe {
      while (lit[n] != 0u8) n += 1;
      return this.intern(lit as usize, n);
    }
  }

  getPtr(id: i32): usize {
    if (id < 0 || id >= this.count) return 0;
    unsafe {
      return (this.bytes as usize) + (this.offsets[id] as usize);
    }
  }

  getLen(id: i32): i32 {
    if (id < 0 || id >= this.count) return 0;
    unsafe {
      return this.lens[id];
    }
  }

  eqLit(id: i32, lit: u8*): bool {
    if (id < 0 || id >= this.count) return false;
    unsafe {
      let n: i32 = 0;
      while (lit[n] != 0u8) n += 1;
      if (this.lens[id] != n) return false;
      let off: i32 = this.offsets[id];
      for (let i: i32 = 0; i < n; i += 1) {
        if (this.bytes[off + i] != lit[i]) return false;
      }
      return true;
    }
  }
}

export class SysmlNode {
  id: i32;
  kind: i32;
  nameId: i32;
  typeNameId: i32;
  parentId: i32;
  srcNameId: i32;
  dstNameId: i32;
  docId: i32;
  exprId: i32;
  isConjugated: bool;
  line: i32;

  constructor(id: i32, kind: i32, nameId: i32, parentId: i32, line: i32) {
    this.id = id;
    this.kind = kind;
    this.nameId = nameId;
    this.typeNameId = -1;
    this.parentId = parentId;
    this.srcNameId = -1;
    this.dstNameId = -1;
    this.docId = -1;
    this.exprId = -1;
    this.isConjugated = false;
    this.line = line;
  }
}

export class SysmlEdge {
  kind: i32;
  fromNode: i32;
  toNode: i32;

  constructor(kind: i32, fromNode: i32, toNode: i32) {
    this.kind = kind;
    this.fromNode = fromNode;
    this.toNode = toNode;
  }
}

export class SysmlTraceReport {
  totalRequirements: i32;
  satisfiedCount: i32;
  verifiedCount: i32;
  unsatisfiedCount: i32;
  unverifiedCount: i32;
  danglingRefCount: i32;
  satisfactionCoverage: f64;
  verificationCoverage: f64;

  constructor() {
    this.totalRequirements = 0;
    this.satisfiedCount = 0;
    this.verifiedCount = 0;
    this.unsatisfiedCount = 0;
    this.unverifiedCount = 0;
    this.danglingRefCount = 0;
    this.satisfactionCoverage = 0.0;
    this.verificationCoverage = 0.0;
  }
}

export class SysmlModel {
  pool: SysmlStringPool;

  nodeCount: i32;
  nodeCap: i32;
  nodes: SysmlNode*;

  edgeCount: i32;
  edgeCap: i32;
  edges: SysmlEdge*;

  constructor() {
    this.pool = new SysmlStringPool();
    this.nodeCount = 0; this.nodeCap = 128;
    this.edgeCount = 0; this.edgeCap = 256;
    unsafe {
      this.nodes = alloc((this.nodeCap as usize) * 8) as SysmlNode*;
      this.edges = alloc((this.edgeCap as usize) * 8) as SysmlEdge*;
    }
  }

  addNode(kind: i32, nameId: i32, parentId: i32, line: i32): i32 {
    unsafe {
      if (this.nodeCount >= this.nodeCap) {
        let nc: i32 = this.nodeCap * 2;
        let arr = alloc((nc as usize) * 8) as SysmlNode*;
        for (let i: i32 = 0; i < this.nodeCount; i += 1) arr[i] = this.nodes[i];
        this.nodes = arr;
        this.nodeCap = nc;
      }
      let id: i32 = this.nodeCount;
      this.nodes[id] = new SysmlNode(id, kind, nameId, parentId, line);
      this.nodeCount = id + 1;
      if (parentId >= 0) {
        this.addEdge(SysmlEdgeKind.Contains as i32, parentId, id);
      }
      return id;
    }
  }

  addEdge(kind: i32, fromNode: i32, toNode: i32): void {
    unsafe {
      if (this.edgeCount >= this.edgeCap) {
        let nc: i32 = this.edgeCap * 2;
        let arr = alloc((nc as usize) * 8) as SysmlEdge*;
        for (let i: i32 = 0; i < this.edgeCount; i += 1) arr[i] = this.edges[i];
        this.edges = arr;
        this.edgeCap = nc;
      }
      this.edges[this.edgeCount] = new SysmlEdge(kind, fromNode, toNode);
      this.edgeCount += 1;
    }
  }

  findNodeByName(nameId: i32): i32 {
    if (nameId < 0) return -1;
    unsafe {
      for (let i: i32 = 0; i < this.nodeCount; i += 1) {
        if (this.nodes[i].nameId == nameId) return i;
      }
    }
    return -1;
  }

  findNodeByLit(lit: u8*): i32 {
    unsafe {
      for (let i: i32 = 0; i < this.nodeCount; i += 1) {
        if (this.pool.eqLit(this.nodes[i].nameId, lit)) return i;
      }
    }
    return -1;
  }

  findNodeByKindAndName(kindA: i32, kindB: i32, nameId: i32): i32 {
    if (nameId < 0) return -1;
    unsafe {
      for (let i: i32 = 0; i < this.nodeCount; i += 1) {
        let n = this.nodes[i];
        if ((n.kind == kindA || n.kind == kindB) && n.nameId == nameId) return i;
      }
    }
    return -1;
  }

  countByKind(kind: i32): i32 {
    let c: i32 = 0;
    unsafe {
      for (let i: i32 = 0; i < this.nodeCount; i += 1) {
        if (this.nodes[i].kind == kind) c += 1;
      }
    }
    return c;
  }
}
