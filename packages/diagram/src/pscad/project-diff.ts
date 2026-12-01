// SPDX-License-Identifier: AGPL-3.0-or-later

import type { PscadComponentLike, PscadProjectLike } from "./types.js";

/**
 * Computes a semantic and visual diff between two PSCAD projects.
 */
export function diffPscadProjects(
  oldProj: PscadProjectLike,
  newProj: PscadProjectLike,
): {
  addedComponents: PscadComponentLike[];
  removedComponents: PscadComponentLike[];
  modifiedComponents: {
    id: string;
    name: string;
    changedParams: { param: string; oldValue: string | number | undefined; newValue: string | number | undefined }[];
  }[];
  diffSummary: string;
} {
  const oldCompMap = new Map<string, PscadComponentLike>(oldProj.rootModule.components.map((c) => [c.id, c]));
  const newCompMap = new Map<string, PscadComponentLike>(newProj.rootModule.components.map((c) => [c.id, c]));

  const addedComponents: PscadComponentLike[] = [];
  const removedComponents: PscadComponentLike[] = [];
  const modifiedComponents: {
    id: string;
    name: string;
    changedParams: { param: string; oldValue: string | number | undefined; newValue: string | number | undefined }[];
  }[] = [];

  for (const [id, newC] of newCompMap) {
    if (!oldCompMap.has(id)) {
      addedComponents.push(newC);
    } else {
      const oldC = oldCompMap.get(id)!;
      const changedParams: {
        param: string;
        oldValue: string | number | undefined;
        newValue: string | number | undefined;
      }[] = [];

      for (const [key, newVal] of Object.entries(newC.parameters)) {
        const oldVal = oldC.parameters[key];
        if (oldVal !== newVal) {
          changedParams.push({ param: key, oldValue: oldVal, newValue: newVal });
        }
      }
      for (const [key, oldVal] of Object.entries(oldC.parameters)) {
        if (!(key in newC.parameters)) {
          changedParams.push({ param: key, oldValue: oldVal, newValue: undefined });
        }
      }

      if (changedParams.length > 0) {
        modifiedComponents.push({
          id,
          name: newC.instanceName || id,
          changedParams,
        });
      }
    }
  }

  for (const [id, oldC] of oldCompMap) {
    if (!newCompMap.has(id)) {
      removedComponents.push(oldC);
    }
  }

  const diffSummary =
    `PSCAD Semantic Diff:\n` +
    `  Added: ${addedComponents.length} components (${addedComponents.map((c) => c.instanceName || c.id).join(", ") || "none"})\n` +
    `  Removed: ${removedComponents.length} components (${removedComponents.map((c) => c.instanceName || c.id).join(", ") || "none"})\n` +
    `  Modified: ${modifiedComponents.length} components (${modifiedComponents.map((c) => `${c.name} [${c.changedParams.map((p) => p.param).join(", ")}]`).join(", ") || "none"})`;

  return {
    addedComponents,
    removedComponents,
    modifiedComponents,
    diffSummary,
  };
}
