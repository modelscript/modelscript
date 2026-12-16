// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/intersect — Bidirectional Modelica 3.x Projection for INTERSECT Decks.
 *
 * Extends eclipseToModelica with IxPy field-management parameters, algebraic limit variables,
 * and structured IXF / IxPy logic annotations.
 */

import { eclipseToModelica } from "@modelscript/eclipse/projections";
import type { IntersectDeck } from "../types.js";

function sanitizeIdent(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9_]/g, "_");
}

export function intersectToModelica(deck: IntersectDeck, modelName = "IntersectReservoirSimulation"): string {
  const baseModelica = eclipseToModelica(deck.eclipse, modelName);
  const fmDeclarations: string[] = [];
  const fmEquations: string[] = [];
  const emitted = new Set<string>();

  if (deck.ixfBlocks.length > 0 || deck.ixpyScripts.length > 0) {
    fmDeclarations.push(`  // --- INTERSECT Field Management (IXF / IxPy) ---`);
    for (const block of deck.ixfBlocks) {
      fmDeclarations.push(`  // IXF Block: ${block.kind}${block.name ? ` "${block.name}"` : ""}`);
    }
  }

  for (const script of deck.ixpyScripts) {
    fmDeclarations.push(
      `  // IxPy Script '${script.name}': wells=[${script.wellRefs.join(", ")}], groups=[${script.groupRefs.join(", ")}]`,
    );
    for (const c of script.constraints) {
      const safeTarget = sanitizeIdent(c.target);
      const safeType = sanitizeIdent(c.constraintType);
      const paramName = `FM_limit_${safeTarget}_${safeType}`;
      const varName = `FM_${safeTarget}_${safeType}`;
      if (emitted.has(paramName)) continue;
      emitted.add(paramName);
      fmDeclarations.push(
        `  parameter Real ${paramName} = ${c.value.toFixed(4)} "IxPy ${c.constraintType} limit for ${c.target}";`,
      );
      fmDeclarations.push(`  Real ${varName}(start = ${c.value.toFixed(4)}) "Active FM constraint for ${c.target}";`);
      fmEquations.push(`  ${varName} = ${paramName};`);
    }
  }

  if (fmDeclarations.length === 0) {
    return baseModelica;
  }

  const eqMarker = "\nequation\n";
  const eqIdx = baseModelica.indexOf(eqMarker);
  if (eqIdx === -1) {
    return `${baseModelica}\n${fmDeclarations.join("\n")}`;
  }

  const beforeEq = baseModelica.slice(0, eqIdx);
  const afterEq = baseModelica.slice(eqIdx + eqMarker.length);
  const extraEqStr = fmEquations.length > 0 ? `${fmEquations.join("\n")}\n` : "";

  return `${beforeEq}\n${fmDeclarations.join("\n")}\n\nequation\n${extraEqStr}${afterEq}`;
}
