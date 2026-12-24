// SPDX-License-Identifier: AGPL-3.0-or-later
// Acausal conservation & connect() graph solver for DaeModel:
// - Union-Find equivalence classes for potential variables (v_0 = v_1 = ...)
// - Flow conservation / Kirchhoff Current Law (i_0 + i_1 + ... + i_{k-1} = 0)
// - Overdetermined connector spanning-tree cycle breaking (Connections.root / branch)
import { allocUninit } from "../mem/arena";
import { bytesSliceEqual, copyBytes, fillBytes } from "../mem/bytes";
import { String } from "../text/string";
import { DAE_OP_ADD, DAE_VFLAG_FLOW, DAE_VFLAG_STREAM, DaeModel } from "./dae-model";
import { daeAddSimpleEq, daeExprBin, daeExprReal, daeExprVar } from "./dae-builder";

export const CONNECTOR_ROLE_UNKNOWN: i32 = 0;
export const CONNECTOR_ROLE_POTENTIAL: i32 = 1;
export const CONNECTOR_ROLE_FLOW: i32 = 2;

const CG_INIT_PORTS: i32 = 64;
const CG_INIT_PVARS: i32 = 256;

export class ConnectGraph {
  model: DaeModel;
  portCount: i32;
  portCap: i32;
  parent: i32*;
  overdetParent: i32*;
  isRoot: i32*;
  portVarHead: i32*;
  portDegree: i32*;

  pvarCount: i32;
  pvarCap: i32;
  pvVarId: i32*;
  pvSlot: i32*;
  pvIsFlow: i32*;
  pvIsStream: i32*;
  pvNext: i32*;

  flowCount: i32;
  emittedEqs: i32;
}

function cgAllocI32(n: i32, fillVal: i32): i32* {
  let sz: i32 = n if n > 0 else 1;
  let p: i32* = 0 as i32*;
  unsafe {
    p = allocUninit((sz as usize) * 4usize) as i32*;
    for (let i: i32 = 0; i < sz; i += 1) p[i] = fillVal;
  }
  return p;
}

function cgGrowI32(oldP: i32*, oldN: i32, newCap: i32, fillVal: i32): i32* {
  let np: i32* = cgAllocI32(newCap, fillVal);
  if (oldN > 0) {
    copyBytes(np as usize, oldP as usize, (oldN as usize) * 4usize);
  }
  return np;
}

function cgUfFind(parent: i32*, x: i32): i32 {
  let r: i32 = x;
  unsafe {
    while (parent[r] != r) r = parent[r];
    let cur: i32 = x;
    while (cur != r) {
      let nxt: i32 = parent[cur];
      parent[cur] = r;
      cur = nxt;
    }
  }
  return r;
}

function cgUfUnion(parent: i32*, a: i32, b: i32): bool {
  let ra: i32 = cgUfFind(parent, a);
  let rb: i32 = cgUfFind(parent, b);
  if (ra == rb) return false;
  unsafe {
    if (ra < rb) parent[rb] = ra;
    else parent[ra] = rb;
  }
  return true;
}

export function connectGraphNew(m: DaeModel): ConnectGraph {
  let g: ConnectGraph = new ConnectGraph();
  g.model = m;
  g.portCount = 0;
  g.portCap = CG_INIT_PORTS;
  g.parent = cgAllocI32(CG_INIT_PORTS, 0);
  g.overdetParent = cgAllocI32(CG_INIT_PORTS, 0);
  g.isRoot = cgAllocI32(CG_INIT_PORTS, 0);
  g.portVarHead = cgAllocI32(CG_INIT_PORTS, -1);
  g.portDegree = cgAllocI32(CG_INIT_PORTS, 0);
  unsafe {
    for (let i: i32 = 0; i < CG_INIT_PORTS; i += 1) {
      g.parent[i] = i;
      g.overdetParent[i] = i;
    }
  }

  g.pvarCount = 0;
  g.pvarCap = CG_INIT_PVARS;
  g.pvVarId = cgAllocI32(CG_INIT_PVARS, -1);
  g.pvSlot = cgAllocI32(CG_INIT_PVARS, 0);
  g.pvIsFlow = cgAllocI32(CG_INIT_PVARS, 0);
  g.pvIsStream = cgAllocI32(CG_INIT_PVARS, 0);
  g.pvNext = cgAllocI32(CG_INIT_PVARS, -1);

  g.flowCount = 0;
  g.emittedEqs = 0;
  return g;
}

function cgGrowPorts(g: ConnectGraph): void {
  if (g.portCount < g.portCap) return;
  let oldCap: i32 = g.portCap;
  let nc: i32 = oldCap * 2;
  g.parent = cgGrowI32(g.parent, oldCap, nc, 0);
  g.overdetParent = cgGrowI32(g.overdetParent, oldCap, nc, 0);
  g.isRoot = cgGrowI32(g.isRoot, oldCap, nc, 0);
  g.portVarHead = cgGrowI32(g.portVarHead, oldCap, nc, -1);
  g.portDegree = cgGrowI32(g.portDegree, oldCap, nc, 0);
  unsafe {
    for (let i: i32 = oldCap; i < nc; i += 1) {
      g.parent[i] = i;
      g.overdetParent[i] = i;
    }
  }
  g.portCap = nc;
}

function cgGrowPvars(g: ConnectGraph): void {
  if (g.pvarCount < g.pvarCap) return;
  let oldCap: i32 = g.pvarCap;
  let nc: i32 = oldCap * 2;
  g.pvVarId = cgGrowI32(g.pvVarId, oldCap, nc, -1);
  g.pvSlot = cgGrowI32(g.pvSlot, oldCap, nc, 0);
  g.pvIsFlow = cgGrowI32(g.pvIsFlow, oldCap, nc, 0);
  g.pvIsStream = cgGrowI32(g.pvIsStream, oldCap, nc, 0);
  g.pvNext = cgGrowI32(g.pvNext, oldCap, nc, -1);
  g.pvarCap = nc;
}

export function connectNewPort(g: ConnectGraph): i32 {
  cgGrowPorts(g);
  let pid: i32 = g.portCount;
  unsafe {
    g.parent[pid] = pid;
    g.overdetParent[pid] = pid;
    g.isRoot[pid] = 0;
    g.portVarHead[pid] = -1;
    g.portDegree[pid] = 0;
  }
  g.portCount = pid + 1;
  return pid;
}

export function connectAddPortVar(g: ConnectGraph, portId: i32, slotIdx: i32, varId: i32): void {
  if (portId < 0 || portId >= g.portCount || varId < 0 || varId >= g.model.varCount) return;
  cgGrowPvars(g);
  let flags: i32 = 0;
  unsafe { flags = g.model.varFlags[varId]; }
  let isFlow: i32 = 1 if (flags & DAE_VFLAG_FLOW) != 0 else 0;
  let isStream: i32 = 1 if (flags & DAE_VFLAG_STREAM) != 0 else 0;
  let idx: i32 = g.pvarCount;
  unsafe {
    g.pvVarId[idx] = varId;
    g.pvSlot[idx] = slotIdx;
    g.pvIsFlow[idx] = isFlow;
    g.pvIsStream[idx] = isStream;
    g.pvNext[idx] = g.portVarHead[portId];
    g.portVarHead[portId] = idx;
  }
  g.pvarCount = idx + 1;
  if (isFlow != 0) g.flowCount += 1;
}

export function connectAddPin(g: ConnectGraph, potentialVarId: i32, flowVarId: i32): i32 {
  let pid: i32 = connectNewPort(g);
  connectAddPortVar(g, pid, 0, potentialVarId);
  if (flowVarId >= 0) {
    connectAddPortVar(g, pid, 1, flowVarId);
  }
  return pid;
}

function cgUnitEq(u: String, lit: u8*, litLen: i32): bool {
  if ((u.len as i32) != litLen) return false;
  return bytesSliceEqual(u.data as usize, u.len as i32, lit as usize, litLen);
}

// Infers acausal connector causality (flow/through vs potential/across) directly from SI unit symbols.
export function daeInferUnitRole(unitName: String): i32 {
  if (unitName.len <= 0) return CONNECTOR_ROLE_UNKNOWN;
  unsafe {
    // Through / Flow quantities (conservation: sum = 0)
    if (cgUnitEq(unitName, "A" as u8*, 1) ||
        cgUnitEq(unitName, "mA" as u8*, 2) ||
        cgUnitEq(unitName, "kA" as u8*, 2) ||
        cgUnitEq(unitName, "N" as u8*, 1) ||
        cgUnitEq(unitName, "kN" as u8*, 2) ||
        cgUnitEq(unitName, "W" as u8*, 1) ||
        cgUnitEq(unitName, "kW" as u8*, 2) ||
        cgUnitEq(unitName, "N*m" as u8*, 3) ||
        cgUnitEq(unitName, "N.m" as u8*, 3) ||
        cgUnitEq(unitName, "kg/s" as u8*, 4) ||
        cgUnitEq(unitName, "m3/s" as u8*, 4) ||
        cgUnitEq(unitName, "m^3/s" as u8*, 5) ||
        cgUnitEq(unitName, "mol/s" as u8*, 5)) {
      return CONNECTOR_ROLE_FLOW;
    }
    // Across / Potential quantities (equivalence: v_0 = v_1 = ...)
    if (cgUnitEq(unitName, "V" as u8*, 1) ||
        cgUnitEq(unitName, "mV" as u8*, 2) ||
        cgUnitEq(unitName, "kV" as u8*, 2) ||
        cgUnitEq(unitName, "m" as u8*, 1) ||
        cgUnitEq(unitName, "mm" as u8*, 2) ||
        cgUnitEq(unitName, "m/s" as u8*, 3) ||
        cgUnitEq(unitName, "K" as u8*, 1) ||
        cgUnitEq(unitName, "degC" as u8*, 4) ||
        cgUnitEq(unitName, "Pa" as u8*, 2) ||
        cgUnitEq(unitName, "kPa" as u8*, 3) ||
        cgUnitEq(unitName, "bar" as u8*, 3) ||
        cgUnitEq(unitName, "rad" as u8*, 3) ||
        cgUnitEq(unitName, "rad/s" as u8*, 5) ||
        cgUnitEq(unitName, "Wb" as u8*, 2)) {
      return CONNECTOR_ROLE_POTENTIAL;
    }
  }
  return CONNECTOR_ROLE_UNKNOWN;
}

// Adds a connector variable whose flow/potential role is inferred from its SI unit (zero `flow` flag ceremony).
export function connectAddUnitPortVar(
  g: ConnectGraph,
  portId: i32,
  slotIdx: i32,
  varId: i32,
  unitName: String
): i32 {
  let role: i32 = daeInferUnitRole(unitName);
  if (role == CONNECTOR_ROLE_FLOW && varId >= 0 && varId < g.model.varCount) {
    unsafe {
      g.model.varFlags[varId] = g.model.varFlags[varId] | DAE_VFLAG_FLOW;
    }
  }
  connectAddPortVar(g, portId, slotIdx, varId);
  return role;
}

export function connectPorts(g: ConnectGraph, portA: i32, portB: i32): void {
  if (portA < 0 || portB < 0 || portA >= g.portCount || portB >= g.portCount || portA == portB) return;
  cgUfUnion(g.parent, portA, portB);
  unsafe {
    g.portDegree[portA] += 1;
    g.portDegree[portB] += 1;
  }
}

export function connectAreConnected(g: ConnectGraph, portA: i32, portB: i32): bool {
  if (portA < 0 || portB < 0 || portA >= g.portCount || portB >= g.portCount) return false;
  return cgUfFind(g.parent, portA) == cgUfFind(g.parent, portB);
}

// Overdetermined connector spanning tree helpers (Connections.root / branch).
export function connectMarkRoot(g: ConnectGraph, portId: i32): void {
  if (portId < 0 || portId >= g.portCount) return;
  unsafe { g.isRoot[portId] = 1; }
}

export function connectBranch(g: ConnectGraph, portA: i32, portB: i32): bool {
  if (portA < 0 || portB < 0 || portA >= g.portCount || portB >= g.portCount) return false;
  return cgUfUnion(g.overdetParent, portA, portB);
}

// Direct Kirchhoff Current Law helper: sum(flowVarIds[0..n)) = 0.
export function connectEmitKcl(m: DaeModel, flowVarIds: i32*, n: i32): i32 {
  if (n <= 0) return -1;
  let acc: i32 = -1;
  unsafe { acc = daeExprVar(m, flowVarIds[0]); }
  for (let i: i32 = 1; i < n; i += 1) {
    let vid: i32 = 0;
    unsafe { vid = flowVarIds[i]; }
    acc = daeExprBin(m, DAE_OP_ADD, acc, daeExprVar(m, vid));
  }
  return daeAddSimpleEq(m, acc, daeExprReal(m, 0.0));
}

// Expands all connected equivalence classes into potential equality equations
// and Kirchhoff flow conservation equations (`sum(flow) = 0`) in `g.model`.
// Returns total number of equations emitted.
export function connectEmitEquations(g: ConnectGraph): i32 {
  let nPorts: i32 = g.portCount;
  if (nPorts <= 0) return 0;
  let m: DaeModel = g.model;
  let emitted: i32 = 0;

  let visitedRoot: i32* = cgAllocI32(nPorts, 0);
  // Temp arrays to group ports belonging to a single connected component
  let compPorts: i32* = cgAllocI32(nPorts, 0);
  let flowVars: i32* = cgAllocI32(g.pvarCount + 1, -1);

  for (let p: i32 = 0; p < nPorts; p += 1) {
    let r: i32 = cgUfFind(g.parent, p);
    let already: i32 = 0;
    unsafe { already = visitedRoot[r]; }
    if (already != 0) continue;
    unsafe { visitedRoot[r] = 1; }

    // Collect all ports in equivalence class `r`
    let compLen: i32 = 0;
    for (let q: i32 = 0; q < nPorts; q += 1) {
      if (cgUfFind(g.parent, q) == r) {
        unsafe { compPorts[compLen] = q; }
        compLen += 1;
      }
    }
    if (compLen <= 0) continue;

    // Determine max distinct slots in this component (up to 64 slots)
    let maxSlot: i32 = -1;
    let minSlot: i32 = 1000000;
    for (let ci: i32 = 0; ci < compLen; ci += 1) {
      let port: i32 = 0;
      let node: i32 = -1;
      unsafe {
        port = compPorts[ci];
        node = g.portVarHead[port];
      }
      while (node >= 0) {
        let sl: i32 = 0;
        let nxt: i32 = -1;
        unsafe {
          sl = g.pvSlot[node];
          nxt = g.pvNext[node];
        }
        if (sl > maxSlot) maxSlot = sl;
        if (sl < minSlot) minSlot = sl;
        node = nxt;
      }
    }
    if (maxSlot < minSlot) continue;

    for (let slot: i32 = minSlot; slot <= maxSlot; slot += 1) {
      let firstPotVar: i32 = -1;
      let nFlow: i32 = 0;
      for (let ci: i32 = 0; ci < compLen; ci += 1) {
        let port: i32 = 0;
        let node: i32 = -1;
        unsafe {
          port = compPorts[ci];
          node = g.portVarHead[port];
        }
        while (node >= 0) {
          let sl: i32 = 0;
          let vid: i32 = -1;
          let isF: i32 = 0;
          let isS: i32 = 0;
          let nxt: i32 = -1;
          unsafe {
            sl = g.pvSlot[node];
            vid = g.pvVarId[node];
            isF = g.pvIsFlow[node];
            isS = g.pvIsStream[node];
            nxt = g.pvNext[node];
          }
          if (sl == slot) {
            if (isF != 0) {
              unsafe { flowVars[nFlow] = vid; }
              nFlow += 1;
            } else if (isS == 0) {
              // Potential variable: chain equality with first variable in class
              if (compLen >= 2) {
                if (firstPotVar < 0) {
                  firstPotVar = vid;
                } else if (firstPotVar != vid) {
                  daeAddSimpleEq(m, daeExprVar(m, firstPotVar), daeExprVar(m, vid));
                  emitted += 1;
                }
              }
            }
          }
          node = nxt;
        }
      }
      // Emit Kirchhoff Current Law: sum of flows = 0 (also handles unconnected pin flow = 0!)
      if (nFlow > 0) {
        connectEmitKcl(m, flowVars, nFlow);
        emitted += 1;
      }
    }
  }
  g.emittedEqs += emitted;
  return emitted;
}
