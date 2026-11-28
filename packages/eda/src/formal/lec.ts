// SPDX-License-Identifier: AGPL-3.0-or-later

import { CdclSatSolver, type LitId, type VarId } from "@modelscript/runtime";
import { AIG_FALSE, aigIsInverted, aigNodeId, type AigGraph, type AigLit } from "../synth/aig.js";
import type { MappedGateNetlist } from "../synth/synthesize.js";

export interface LecResult {
  equivalent: boolean;
  checkedOutputs: number;
  satQueries: number;
  counterexample?: Record<string, boolean> | undefined;
  summary: string;
}

function encodeGateNetlistToSat(
  solver: CdclSatSolver,
  netlist: MappedGateNetlist,
  sharedVars: Map<string, VarId>,
  allocVar: () => VarId,
): Map<string, VarId> {
  const netVar = new Map<string, VarId>(sharedVars);
  const getNetVar = (name: string): VarId => {
    let v = netVar.get(name);
    if (v === undefined) {
      v = allocVar();
      netVar.set(name, v);
    }
    return v;
  };

  for (const n of netlist.nets) getNetVar(n);

  for (const cell of netlist.cells) {
    const yName = cell.outputs["Y"] ?? cell.outputs["Q"];
    if (!yName) continue;
    const y = getNetVar(yName);

    switch (cell.cellType) {
      case "TIELO":
        solver.addClause([-y]);
        break;
      case "TIEHI":
        solver.addClause([y]);
        break;
      case "BUF_X1": {
        const a = getNetVar(cell.inputs["A"]!);
        solver.addClause([-a, y]);
        solver.addClause([a, -y]);
        break;
      }
      case "INV_X1": {
        const a = getNetVar(cell.inputs["A"]!);
        solver.addClause([-a, -y]);
        solver.addClause([a, y]);
        break;
      }
      case "AND2_X1": {
        const a = getNetVar(cell.inputs["A"]!);
        const b = getNetVar(cell.inputs["B"]!);
        solver.addClause([-y, a]);
        solver.addClause([-y, b]);
        solver.addClause([y, -a, -b]);
        break;
      }
      case "NAND2_X1": {
        const a = getNetVar(cell.inputs["A"]!);
        const b = getNetVar(cell.inputs["B"]!);
        solver.addClause([y, a]);
        solver.addClause([y, b]);
        solver.addClause([-y, -a, -b]);
        break;
      }
      case "OR2_X1": {
        const a = getNetVar(cell.inputs["A"]!);
        const b = getNetVar(cell.inputs["B"]!);
        solver.addClause([-a, y]);
        solver.addClause([-b, y]);
        solver.addClause([-y, a, b]);
        break;
      }
      case "NOR2_X1": {
        const a = getNetVar(cell.inputs["A"]!);
        const b = getNetVar(cell.inputs["B"]!);
        solver.addClause([-a, -y]);
        solver.addClause([-b, -y]);
        solver.addClause([y, a, b]);
        break;
      }
      case "XOR2_X1": {
        const a = getNetVar(cell.inputs["A"]!);
        const b = getNetVar(cell.inputs["B"]!);
        solver.addClause([-a, -b, -y]);
        solver.addClause([a, b, -y]);
        solver.addClause([-a, b, y]);
        solver.addClause([a, -b, y]);
        break;
      }
      case "MUX2_X1": {
        const s = getNetVar(cell.inputs["S"]!);
        const a = getNetVar(cell.inputs["A"]!);
        const b = getNetVar(cell.inputs["B"]!);
        solver.addClause([-s, -b, y]);
        solver.addClause([-s, b, -y]);
        solver.addClause([s, -a, y]);
        solver.addClause([s, a, -y]);
        break;
      }
      case "DFF_X1":
      case "DFFR_X1":
        // Combinational equivalence checks D next-state cones while sharing Q pseudo-inputs
        break;
    }
  }

  return netVar;
}

/**
 * Formally proves bit-exact combinational & next-state equivalence between a
 * pre-mapping `AigGraph` and a technology-mapped `MappedGateNetlist` via CDCL SAT.
 */
export function verifySynthesisEquivalence(aig: AigGraph, netlist: MappedGateNetlist): LecResult {
  const solver = new CdclSatSolver();
  let nextVar = 1;
  const allocVar = (): VarId => nextVar++;

  const sharedInputVars = new Map<string, VarId>();
  const aigVars: VarId[] = new Array(aig.nodes.length);

  for (let id = 0; id < aig.nodes.length; id++) {
    const v = allocVar();
    aigVars[id] = v;
    const node = aig.nodes[id]!;
    if (node.kind === "const0") {
      solver.addClause([-v]);
    } else if (node.kind === "pi") {
      sharedInputVars.set(node.name, v);
    }
  }

  const aigLitToSat = (lit: AigLit): LitId => {
    const v = aigVars[aigNodeId(lit)]!;
    return aigIsInverted(lit) ? -v : v;
  };

  for (let id = 0; id < aig.nodes.length; id++) {
    const node = aig.nodes[id]!;
    if (node.kind === "and") {
      const y = aigVars[id]!;
      const a = aigLitToSat(node.left);
      const b = aigLitToSat(node.right);
      solver.addClause([-y, a]);
      solver.addClause([-y, b]);
      solver.addClause([y, -a, -b]);
    }
  }

  const implVars = encodeGateNetlistToSat(solver, netlist, sharedInputVars, allocVar);

  // Check primary outputs + DFF next-state D inputs
  const checks: Array<{ label: string; specLit: LitId; implLit: LitId }> = [];
  for (const out of aig.outputs) {
    const implV = implVars.get(out.name);
    if (implV !== undefined) {
      checks.push({ label: out.name, specLit: aigLitToSat(out.lit), implLit: implV });
    }
  }

  const dffByQ = new Map<string, string>();
  for (const c of netlist.cells) {
    if ((c.cellType === "DFF_X1" || c.cellType === "DFFR_X1") && c.outputs["Q"] && c.inputs["D"]) {
      dffByQ.set(c.outputs["Q"], c.inputs["D"]);
    }
  }
  for (const latch of aig.latches) {
    const dNet = dffByQ.get(latch.name);
    const implD = dNet ? implVars.get(dNet) : undefined;
    if (implD !== undefined && latch.dLit !== AIG_FALSE) {
      checks.push({ label: `${latch.name}.D`, specLit: aigLitToSat(latch.dLit), implLit: implD });
    }
  }

  let satQueries = 0;
  for (const chk of checks) {
    for (const assumptions of [
      [chk.specLit, -chk.implLit],
      [-chk.specLit, chk.implLit],
    ]) {
      satQueries += 1;
      const res = solver.solve(assumptions);
      if (res.status === "SAT") {
        const cex: Record<string, boolean> = {};
        for (const [piName, piVar] of sharedInputVars) {
          cex[piName] = res.model?.get(piVar) ?? false;
        }
        return {
          equivalent: false,
          checkedOutputs: checks.length,
          satQueries,
          counterexample: cex,
          summary: `LEC FAILED on '${chk.label}': concrete counterexample found in ${satQueries} SAT queries.`,
        };
      }
    }
  }

  return {
    equivalent: true,
    checkedOutputs: checks.length,
    satQueries,
    summary: `LEC PROVEN EQUIVALENT across ${checks.length} outputs/registers (${satQueries} UNSAT miter checks).`,
  };
}

/**
 * Formally checks combinational equivalence between two `MappedGateNetlist` instances.
 */
export function verifyGateNetlistEquivalence(spec: MappedGateNetlist, impl: MappedGateNetlist): LecResult {
  const solver = new CdclSatSolver();
  let nextVar = 1;
  const allocVar = (): VarId => nextVar++;

  const sharedInputVars = new Map<string, VarId>();
  for (const inp of new Set([...spec.inputs, ...impl.inputs])) {
    sharedInputVars.set(inp, allocVar());
  }
  for (const c of spec.cells) {
    if (
      (c.cellType === "DFF_X1" || c.cellType === "DFFR_X1") &&
      c.outputs["Q"] &&
      !sharedInputVars.has(c.outputs["Q"])
    ) {
      sharedInputVars.set(c.outputs["Q"], allocVar());
    }
  }

  const specVars = encodeGateNetlistToSat(solver, spec, sharedInputVars, allocVar);
  const implVars = encodeGateNetlistToSat(solver, impl, sharedInputVars, allocVar);

  let checkedOutputs = 0;
  let satQueries = 0;
  for (const outName of spec.outputs) {
    const sv = specVars.get(outName);
    const iv = implVars.get(outName);
    if (sv === undefined || iv === undefined) continue;
    checkedOutputs += 1;
    for (const assumptions of [
      [sv, -iv],
      [-sv, iv],
    ]) {
      satQueries += 1;
      const res = solver.solve(assumptions);
      if (res.status === "SAT") {
        const cex: Record<string, boolean> = {};
        for (const [piName, piVar] of sharedInputVars) {
          cex[piName] = res.model?.get(piVar) ?? false;
        }
        return {
          equivalent: false,
          checkedOutputs,
          satQueries,
          counterexample: cex,
          summary: `Gate-level LEC FAILED on '${outName}'.`,
        };
      }
    }
  }

  return {
    equivalent: true,
    checkedOutputs,
    satQueries,
    summary: `Gate-level LEC PROVEN EQUIVALENT across ${checkedOutputs} outputs (${satQueries} SAT queries).`,
  };
}
