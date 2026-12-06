// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Direct linear-memory DAE arena lowering for `@modelscript/avl`.
 *
 * Lowers AVL reference geometry (`Sref`, `Cref`, `Bref`, `Mach`, `Xref`, `Yref`, `Zref`),
 * vortex-lattice surface/section/control parameters, XFOIL airfoil geometry, and
 * Prandtl-Glauert / lifting-line aerodynamic lift & drag relations into `DAEBuilder`.
 */

import { BinOp, Causality, DAEBuilder, EqKind, type IDaeBuilder, VarType, Variability } from "@modelscript/runtime";
import { parseAvl } from "../parser/index.js";
import type { AvlProgram } from "../types.js";

export interface AvlDaeLoweringResult {
  dae: IDaeBuilder;
  stateVarIndices: number[];
  parameterIndices: number[];
  equationCount: number;
  variableMap: Map<string, number>;
}

function sanitizeIdent(raw: string): string {
  return (
    raw
      .replace(/[^A-Za-z0-9_]/g, "_")
      .replace(/_+/g, "_")
      .replace(/^_|_$/g, "") || "item"
  );
}

/**
 * Lowers an AVL/XFOIL source string or parsed {@link AvlProgram} into `@modelscript/runtime`'s `IDaeBuilder`.
 */
export function lowerAvlToDae(programOrText: AvlProgram | string, dae?: IDaeBuilder): AvlDaeLoweringResult {
  const program = typeof programOrText === "string" ? parseAvl(programOrText) : programOrText;
  const builder: IDaeBuilder = dae ?? new DAEBuilder();

  const variableMap = new Map<string, number>();
  const stateVarIndices: number[] = [];
  const parameterIndices: number[] = [];
  const seenParams = new Set<number>();
  const seenStates = new Set<number>();
  let equationCount = 0;

  function getOrAddVar(
    name: string,
    varType: VarType = VarType.Real,
    variability: Variability = Variability.Continuous,
    causality: Causality = Causality.Local,
    startVal: number = 0.0,
  ): number {
    const mapped = variableMap.get(name);
    if (mapped !== undefined) return mapped;

    const existing = builder.lookupVariable(name);
    if (existing !== -1) {
      variableMap.set(name, existing);
      return existing;
    }

    const idx = builder.addVariable(name, varType, variability, causality, startVal);
    variableMap.set(name, idx);
    if (variability === Variability.Parameter && !seenParams.has(idx)) {
      seenParams.add(idx);
      parameterIndices.push(idx);
    }
    return idx;
  }

  function addEq(lhsId: number, rhsId: number): void {
    builder.addEquation(EqKind.Simple, lhsId, rhsId);
    equationCount++;
  }

  if (program.kind === "airfoil") {
    const nPts = program.airfoilPoints.length;
    let yMin = 0;
    let yMax = 0;
    let xMin = 0;
    let xMax = 1;
    if (nPts > 0) {
      yMin = Infinity;
      yMax = -Infinity;
      xMin = Infinity;
      xMax = -Infinity;
      for (const pt of program.airfoilPoints) {
        if (pt.y < yMin) yMin = pt.y;
        if (pt.y > yMax) yMax = pt.y;
        if (pt.x < xMin) xMin = pt.x;
        if (pt.x > xMax) xMax = pt.x;
      }
    }
    const chord = Math.max(1e-6, xMax - xMin);
    const thickness = Math.max(0, yMax - yMin);

    getOrAddVar("airfoil_point_count", VarType.Integer, Variability.Discrete, Causality.Local, nPts);
    const chordId = getOrAddVar("Cref", VarType.Real, Variability.Parameter, Causality.Input, chord);
    getOrAddVar("t_c_max", VarType.Real, Variability.Parameter, Causality.Local, thickness / chord);
    const alphaId = getOrAddVar("alpha", VarType.Real, Variability.Continuous, Causality.Input, 0.05);
    const clAlphaId = getOrAddVar("CL_alpha", VarType.Real, Variability.Parameter, Causality.Local, 2 * Math.PI);
    const cd0Id = getOrAddVar("CD0", VarType.Real, Variability.Parameter, Causality.Input, 0.008);
    const clId = getOrAddVar("CL", VarType.Real, Variability.Continuous, Causality.Output, 2 * Math.PI * 0.05);
    const cdId = getOrAddVar("CD", VarType.Real, Variability.Continuous, Causality.Output, 0.008);
    const clDotId = getOrAddVar("CL_eff", VarType.Real, Variability.Continuous, Causality.Local, 2 * Math.PI * 0.05);

    if (!seenStates.has(clId)) {
      seenStates.add(clId);
      stateVarIndices.push(clId);
    }

    // CL = CL_alpha * alpha
    addEq(
      builder.addName(clId),
      builder.addBinaryExpr(BinOp.Mul, builder.addName(clAlphaId), builder.addName(alphaId)),
    );
    // CL_eff = CL * Cref
    addEq(builder.addName(clDotId), builder.addBinaryExpr(BinOp.Mul, builder.addName(clId), builder.addName(chordId)));
    // CD = CD0 + 0.01 * CL * CL
    const clSq = builder.addBinaryExpr(BinOp.Mul, builder.addName(clId), builder.addName(clId));
    const induced = builder.addBinaryExpr(BinOp.Mul, builder.addRealLiteral(0.01), clSq);
    addEq(builder.addName(cdId), builder.addBinaryExpr(BinOp.Add, builder.addName(cd0Id), induced));

    return {
      dae: builder,
      stateVarIndices,
      parameterIndices,
      equationCount,
      variableMap,
    };
  }

  // Reference geometry and flight-condition parameters
  const machVal = program.header.mach ?? 0.0;
  const sRefVal = program.header.sRef ?? 1.0;
  const cRefVal = program.header.cRef ?? 1.0;
  const bRefVal = program.header.bRef ?? 1.0;
  const xRefVal = program.header.xRef ?? 0.0;
  const yRefVal = program.header.yRef ?? 0.0;
  const zRefVal = program.header.zRef ?? 0.0;
  const cd0Val = program.header.cdp ?? 0.02;

  const machId = getOrAddVar("Mach", VarType.Real, Variability.Parameter, Causality.Input, machVal);
  const sRefId = getOrAddVar("Sref", VarType.Real, Variability.Parameter, Causality.Input, sRefVal);
  getOrAddVar("Cref", VarType.Real, Variability.Parameter, Causality.Input, cRefVal);
  const bRefId = getOrAddVar("Bref", VarType.Real, Variability.Parameter, Causality.Input, bRefVal);
  getOrAddVar("Xref", VarType.Real, Variability.Parameter, Causality.Input, xRefVal);
  getOrAddVar("Yref", VarType.Real, Variability.Parameter, Causality.Input, yRefVal);
  getOrAddVar("Zref", VarType.Real, Variability.Parameter, Causality.Input, zRefVal);
  const cd0Id = getOrAddVar("CD0", VarType.Real, Variability.Parameter, Causality.Input, cd0Val);

  const safeMach = Math.min(Math.max(machVal, 0.0), 0.99);
  const betaPgVal = Math.sqrt(Math.max(1e-4, 1.0 - safeMach * safeMach));
  const arVal = sRefVal > 0 ? (bRefVal * bRefVal) / sRefVal : 6.0;
  const oswaldVal = 0.85;
  const clAlphaVal = (2.0 * Math.PI * arVal) / (2.0 + Math.sqrt(4.0 + arVal * arVal * betaPgVal * betaPgVal));
  const alphaStart = 0.05;
  const clStart = clAlphaVal * alphaStart;
  const cdStart = cd0Val + (clStart * clStart) / (Math.PI * Math.max(1e-4, arVal) * oswaldVal);

  const eOswaldId = getOrAddVar("e_oswald", VarType.Real, Variability.Parameter, Causality.Local, oswaldVal);
  const alphaId = getOrAddVar("alpha", VarType.Real, Variability.Continuous, Causality.Input, alphaStart);
  const arId = getOrAddVar("AR", VarType.Real, Variability.Continuous, Causality.Output, arVal);
  const betaPgSqId = getOrAddVar(
    "beta_PG_sq",
    VarType.Real,
    Variability.Continuous,
    Causality.Local,
    betaPgVal * betaPgVal,
  );
  const clAlphaId = getOrAddVar("CL_alpha", VarType.Real, Variability.Parameter, Causality.Local, clAlphaVal);
  const clId = getOrAddVar("CL", VarType.Real, Variability.Continuous, Causality.Output, clStart);
  const cdId = getOrAddVar("CD", VarType.Real, Variability.Continuous, Causality.Output, cdStart);

  if (!seenStates.has(clId)) {
    seenStates.add(clId);
    stateVarIndices.push(clId);
  }
  if (!seenStates.has(cdId)) {
    seenStates.add(cdId);
    stateVarIndices.push(cdId);
  }

  // Structural / discrete configuration counters
  getOrAddVar("surface_count", VarType.Integer, Variability.Discrete, Causality.Local, program.surfaces.length);
  const hasSym = program.surfaces.some((s) => s.yDuplicate !== undefined);
  getOrAddVar("has_yduplicate", VarType.Boolean, Variability.Discrete, Causality.Local, hasSym ? 1 : 0);

  // AR = (Bref * Bref) / Sref
  const bSq = builder.addBinaryExpr(BinOp.Mul, builder.addName(bRefId), builder.addName(bRefId));
  addEq(builder.addName(arId), builder.addBinaryExpr(BinOp.Div, bSq, builder.addName(sRefId)));

  // beta_PG_sq = 1.0 - Mach * Mach
  const machSq = builder.addBinaryExpr(BinOp.Mul, builder.addName(machId), builder.addName(machId));
  addEq(builder.addName(betaPgSqId), builder.addBinaryExpr(BinOp.Sub, builder.addRealLiteral(1.0), machSq));

  // CL = CL_alpha * alpha (+ control increments if controls present)
  let clExpr = builder.addBinaryExpr(BinOp.Mul, builder.addName(clAlphaId), builder.addName(alphaId));

  // Lower surfaces, sections, and control surfaces
  for (const surface of program.surfaces) {
    const sKey = sanitizeIdent(surface.name);
    getOrAddVar(`${sKey}_Nchordwise`, VarType.Integer, Variability.Discrete, Causality.Local, surface.nChordwise);

    if (surface.cdcl) {
      getOrAddVar(`${sKey}_CDmin`, VarType.Real, Variability.Parameter, Causality.Local, surface.cdcl.cd2);
    }

    for (const section of surface.sections) {
      const secPrefix = `${sKey}_sec${section.index}`;
      getOrAddVar(`${secPrefix}_chord`, VarType.Real, Variability.Parameter, Causality.Local, section.chord);
      getOrAddVar(`${secPrefix}_ainc`, VarType.Real, Variability.Parameter, Causality.Local, section.aInc);

      for (const ctrl of section.controls) {
        const cKey = sanitizeIdent(ctrl.name);
        const gainId = getOrAddVar(`${cKey}_gain`, VarType.Real, Variability.Parameter, Causality.Local, ctrl.gain);
        getOrAddVar(`${cKey}_xhinge`, VarType.Real, Variability.Parameter, Causality.Local, ctrl.xHinge);
        const deflId = getOrAddVar(`${cKey}_deflection`, VarType.Real, Variability.Continuous, Causality.Input, 0.0);
        const contrib = builder.addBinaryExpr(
          BinOp.Mul,
          builder.addRealLiteral(0.01),
          builder.addBinaryExpr(BinOp.Mul, builder.addName(gainId), builder.addName(deflId)),
        );
        clExpr = builder.addBinaryExpr(BinOp.Add, clExpr, contrib);
      }
    }
  }

  // CL equation
  addEq(builder.addName(clId), clExpr);

  // CD = CD0 + (CL * CL) / (pi * AR * e_oswald)
  const clSq = builder.addBinaryExpr(BinOp.Mul, builder.addName(clId), builder.addName(clId));
  const denom = builder.addBinaryExpr(
    BinOp.Mul,
    builder.addBinaryExpr(BinOp.Mul, builder.addRealLiteral(Math.PI), builder.addName(arId)),
    builder.addName(eOswaldId),
  );
  const cdInd = builder.addBinaryExpr(BinOp.Div, clSq, denom);
  addEq(builder.addName(cdId), builder.addBinaryExpr(BinOp.Add, builder.addName(cd0Id), cdInd));

  // Lower mass items if .mass file
  if (program.massItems.length > 0) {
    let totalMass = 0;
    for (const item of program.massItems) totalMass += item.mass;
    getOrAddVar("total_mass", VarType.Real, Variability.Parameter, Causality.Local, totalMass);
  }

  // Lower run-case parameters if .run file
  for (const rc of program.runCases) {
    for (const p of rc.params) {
      const pName = `run${rc.index}_${sanitizeIdent(p.name)}`;
      getOrAddVar(pName, VarType.Real, Variability.Parameter, Causality.Input, p.value);
    }
  }

  return {
    dae: builder,
    stateVarIndices,
    parameterIndices,
    equationCount,
    variableMap,
  };
}
