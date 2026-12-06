// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/inchi — Direct Linear-Memory DAE Arena Lowering for Chemical Formulas & Charge.
 *
 * Lowers InChI, SMARTS, and Reaction SMIRKS elemental atom counts, formal charge,
 * molar mass, degree of unsaturation (DBE), and total elemental/charge inventories
 * into ModelScript's zero-GC, structurally square DAEBuilder.
 */

import { BinOp, Causality, DAEBuilder, EqKind, Variability, VarType } from "@modelscript/runtime";
import { STANDARD_ATOMIC_WEIGHTS } from "../parser/inchi-core.js";
import type { InchiDocument, InchiEntry, InchiFormulaCounts } from "../types.js";

export interface InchiDaeOptions {
  builder?: DAEBuilder | undefined;
  modelName?: string | undefined;
}

function createUniqueSanitizer(): (raw: string, fallback: string) => string {
  const used = new Set<string>();
  return (raw: string, fallback: string): string => {
    let base = raw.replace(/[^a-zA-Z0-9_]/g, "_").replace(/^_+|_+$/g, "");
    if (!base) base = fallback;
    if (/^[0-9]/.test(base)) base = `S_${base}`;
    let candidate = base;
    let suffix = 2;
    while (used.has(candidate)) {
      candidate = `${base}_${suffix++}`;
    }
    used.add(candidate);
    return candidate;
  };
}

function computeMolarMass(counts: InchiFormulaCounts): number {
  let mw = 0;
  for (const [elem, count] of Object.entries(counts)) {
    const aw = STANDARD_ATOMIC_WEIGHTS[elem] ?? 12.0;
    mw += aw * count;
  }
  return mw;
}

function isInchiDocument(input: InchiDocument | InchiEntry): input is InchiDocument {
  return "entries" in input && Array.isArray(input.entries);
}

export function lowerInchiToDae(input: InchiDocument | InchiEntry, options?: InchiDaeOptions): DAEBuilder {
  const entries: InchiEntry[] = isInchiDocument(input) ? input.entries : [input];
  const rawModelName =
    options?.modelName ?? (isInchiDocument(input) ? input.sourceFile : input.name) ?? "InchiStoichiometry";
  const modelName = rawModelName.replace(/[^a-zA-Z0-9_]/g, "_") || "InchiStoichiometry";
  const dae = options?.builder ?? new DAEBuilder(undefined, modelName);

  const addAdd = (a: number, b: number): number => dae.addBinaryExpr(BinOp.Add, a, b);
  const addSub = (a: number, b: number): number => dae.addBinaryExpr(BinOp.Sub, a, b);
  const addMul = (a: number, b: number): number => dae.addBinaryExpr(BinOp.Mul, a, b);

  const addParam = (name: string, val: number): string => {
    dae.addVariable(name, VarType.Real, Variability.Parameter, Causality.Local, val);
    dae.addEquation(EqKind.Simple, dae.addNameExpr(name), dae.addRealLiteral(val));
    return name;
  };

  const uniqueId = createUniqueSanitizer();
  const allElements = new Set<string>();
  for (const entry of entries) {
    for (const elem of Object.keys(entry.atomCounts)) {
      allElements.add(elem);
    }
    if (entry.kind === "smirks") {
      for (const elem of Object.keys(entry.products.atomCounts)) {
        allElements.add(elem);
      }
    }
  }

  const speciesContributions: Array<{
    molesName: string;
    chargeName: string;
    elemNames: Map<string, string>;
  }> = [];

  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]!;
    const rawLabel = entry.name ?? (entry.kind === "inchi" ? entry.formula || `Inchi_${i + 1}` : `Species_${i + 1}`);
    const sid = uniqueId(rawLabel, `Species_${i + 1}`);

    const elemNames = new Map<string, string>();
    let mwRhs: number | null = null;
    const mwInit = computeMolarMass(entry.atomCounts);

    for (const [elem, count] of Object.entries(entry.atomCounts)) {
      const nElemName = addParam(`n_${elem}_${sid}`, count);
      elemNames.set(elem, nElemName);
      const aw = STANDARD_ATOMIC_WEIGHTS[elem] ?? 12.0;
      const term = addMul(dae.addRealLiteral(aw), dae.addNameExpr(nElemName));
      mwRhs = mwRhs === null ? term : addAdd(mwRhs, term);
    }

    // Formal charge parameter
    const qName = addParam(`q_${sid}`, entry.formalCharge);

    // Molecular weight observable: MW_<sid> = sum(aw_e * n_e_<sid>)
    const mwName = `MW_${sid}`;
    dae.addVariable(mwName, VarType.Real, Variability.Continuous, Causality.Output, mwInit);
    dae.addEquation(EqKind.Simple, dae.addNameExpr(mwName), mwRhs ?? dae.addRealLiteral(0.0));

    // Degree of unsaturation (DBE): C - H/2 - Halogens/2 + N/2 + 1
    const cCount = entry.atomCounts["C"] ?? 0;
    const hCount = entry.atomCounts["H"] ?? 0;
    const nCount = entry.atomCounts["N"] ?? 0;
    const halCount =
      (entry.atomCounts["F"] ?? 0) +
      (entry.atomCounts["Cl"] ?? 0) +
      (entry.atomCounts["Br"] ?? 0) +
      (entry.atomCounts["I"] ?? 0);
    const dbeVal = cCount > 0 ? cCount - hCount / 2 - halCount / 2 + nCount / 2 + 1 : 0.0;
    const dbeName = `DBE_${sid}`;
    dae.addVariable(dbeName, VarType.Real, Variability.Continuous, Causality.Local, dbeVal);
    if (cCount > 0) {
      const cName = elemNames.get("C");
      let expr = cName !== undefined ? dae.addNameExpr(cName) : dae.addRealLiteral(0.0);
      const hName = elemNames.get("H");
      if (hName !== undefined) {
        expr = addSub(expr, addMul(dae.addRealLiteral(0.5), dae.addNameExpr(hName)));
      }
      for (const hal of ["F", "Cl", "Br", "I"]) {
        const halName = elemNames.get(hal);
        if (halName !== undefined) {
          expr = addSub(expr, addMul(dae.addRealLiteral(0.5), dae.addNameExpr(halName)));
        }
      }
      const nName = elemNames.get("N");
      if (nName !== undefined) {
        expr = addAdd(expr, addMul(dae.addRealLiteral(0.5), dae.addNameExpr(nName)));
      }
      expr = addAdd(expr, dae.addRealLiteral(1.0));
      dae.addEquation(EqKind.Simple, dae.addNameExpr(dbeName), expr);
    } else {
      dae.addEquation(EqKind.Simple, dae.addNameExpr(dbeName), dae.addRealLiteral(0.0));
    }

    // Species molar holdup state: der(moles_<sid>) = 0.0
    const molesName = `moles_${sid}`;
    dae.addVariable(molesName, VarType.Real, Variability.Continuous, Causality.Local, 1.0);
    dae.addEquation(EqKind.Simple, dae.addDerExpr(dae.addNameExpr(molesName)), dae.addRealLiteral(0.0));

    speciesContributions.push({ molesName, chargeName: qName, elemNames });

    // Reaction SMIRKS elemental & charge conservation observables
    if (entry.kind === "smirks") {
      const rxnElems = new Set([...Object.keys(entry.reactants.atomCounts), ...Object.keys(entry.products.atomCounts)]);
      for (const elem of rxnElems) {
        const rCount = entry.reactants.atomCounts[elem] ?? 0;
        const pCount = entry.products.atomCounts[elem] ?? 0;
        const rName = addParam(`n_R_${elem}_${sid}`, rCount);
        const pName = addParam(`n_P_${elem}_${sid}`, pCount);
        const deltaName = `delta_${elem}_${sid}`;
        dae.addVariable(deltaName, VarType.Real, Variability.Continuous, Causality.Output, pCount - rCount);
        dae.addEquation(
          EqKind.Simple,
          dae.addNameExpr(deltaName),
          addSub(dae.addNameExpr(pName), dae.addNameExpr(rName)),
        );
      }
      const qRName = addParam(`q_R_${sid}`, entry.reactants.formalCharge);
      const qPName = addParam(`q_P_${sid}`, entry.products.formalCharge);
      const deltaQName = `delta_q_${sid}`;
      dae.addVariable(
        deltaQName,
        VarType.Real,
        Variability.Continuous,
        Causality.Output,
        entry.products.formalCharge - entry.reactants.formalCharge,
      );
      dae.addEquation(
        EqKind.Simple,
        dae.addNameExpr(deltaQName),
        addSub(dae.addNameExpr(qPName), dae.addNameExpr(qRName)),
      );
    }
  }

  // Document-level elemental inventory & net charge balance observables
  for (const elem of allElements) {
    let initTotal = 0;
    let totalRhs: number | null = null;
    for (let i = 0; i < entries.length; i++) {
      const contrib = speciesContributions[i]!;
      const elemName = contrib.elemNames.get(elem);
      if (elemName !== undefined) {
        initTotal += entries[i]!.atomCounts[elem] ?? 0;
        const term = addMul(dae.addNameExpr(elemName), dae.addNameExpr(contrib.molesName));
        totalRhs = totalRhs === null ? term : addAdd(totalRhs, term);
      }
    }
    const totName = `N_total_${elem}`;
    dae.addVariable(totName, VarType.Real, Variability.Continuous, Causality.Output, initTotal);
    dae.addEquation(EqKind.Simple, dae.addNameExpr(totName), totalRhs ?? dae.addRealLiteral(0.0));
  }

  let qInitTotal = 0;
  let qTotalRhs: number | null = null;
  for (let i = 0; i < entries.length; i++) {
    const contrib = speciesContributions[i]!;
    qInitTotal += entries[i]!.formalCharge;
    const term = addMul(dae.addNameExpr(contrib.chargeName), dae.addNameExpr(contrib.molesName));
    qTotalRhs = qTotalRhs === null ? term : addAdd(qTotalRhs, term);
  }
  dae.addVariable("Q_total", VarType.Real, Variability.Continuous, Causality.Output, qInitTotal);
  dae.addEquation(EqKind.Simple, dae.addNameExpr("Q_total"), qTotalRhs ?? dae.addRealLiteral(0.0));

  return dae;
}
