// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  computeMinimalTextEdit,
  deduplicateAndSort,
  type DiagramApplyEditsParams,
  type DiagramApplyEditsResult,
  type DiagramBackend,
} from "@modelscript/diagram/protocol";
import {
  ModelicaDiagramBackend as ModelicaDiagramBackendCore,
  processDiagramEditBatch as processDiagramEditBatchCore,
  type ModelicaBackendDeps,
} from "@modelscript/modelica/diagram";
import { computeModelicaComponentDropEdits, resolveCrossLanguageComponentDrop } from "../cross-language-drop.js";

export { computeMinimalTextEdit, deduplicateAndSort, type DiagramBackend };
export type { ModelicaBackendDeps };

const lspModelicaCrossLanguageDrop = {
  resolveCrossLanguageComponentDrop,
  computeModelicaComponentDropEdits,
};

export class ModelicaDiagramBackend extends ModelicaDiagramBackendCore {
  constructor(deps: ModelicaBackendDeps) {
    super(deps.crossLanguageDrop ? deps : { ...deps, crossLanguageDrop: lspModelicaCrossLanguageDrop });
  }
}

export function processDiagramEditBatch(
  request: DiagramApplyEditsParams,
  classInstance: Parameters<typeof processDiagramEditBatchCore>[1],
  docText: string,
  unifiedIndex?: Parameters<typeof processDiagramEditBatchCore>[3],
  dropIconOptions?: Parameters<typeof processDiagramEditBatchCore>[4],
): DiagramApplyEditsResult {
  const opts = dropIconOptions?.crossLanguageDrop
    ? dropIconOptions
    : { ...dropIconOptions, crossLanguageDrop: lspModelicaCrossLanguageDrop };
  return processDiagramEditBatchCore(request, classInstance, docText, unifiedIndex, opts);
}
