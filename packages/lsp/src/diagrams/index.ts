// SPDX-License-Identifier: AGPL-3.0-or-later

import type { DiagramBackend, DiagramBackendHost } from "@modelscript/diagram/protocol";
import {
  computePscadComponentDropEdits,
  computeSimulinkComponentDropEdits,
  computeSpiceComponentDropEdits,
  createDropBatchState,
  mergeCoincidentInsertEdits,
  registerPscadDropBuilder,
  registerSimulinkDropBuilder,
  registerSpiceDropBuilder,
  resolveCrossLanguageComponentDrop,
} from "../cross-language-drop.js";

const lspCrossLanguageDrop = {
  createDropBatchState,
  mergeCoincidentInsertEdits,
  computeSpiceComponentDropEdits,
  computeSimulinkComponentDropEdits,
  computePscadComponentDropEdits,
  resolveCrossLanguageComponentDrop,
};

function withCrossLanguageDrop(backends: DiagramBackendHost): DiagramBackendHost {
  return backends.crossLanguageDrop ? backends : { ...backends, crossLanguageDrop: lspCrossLanguageDrop };
}

function createLazyDiagramBackend(loader: () => Promise<DiagramBackend>): DiagramBackend {
  let cached: Promise<DiagramBackend> | null = null;
  const load = (): Promise<DiagramBackend> => {
    if (!cached) cached = loader();
    return cached;
  };
  return {
    async getData(params) {
      return (await load()).getData(params);
    },
    async getComponentProperties(params) {
      return (await load()).getComponentProperties(params);
    },
    async applyEdits(params) {
      return (await load()).applyEdits(params);
    },
    async getPalette(params) {
      const b = await load();
      return b.getPalette ? b.getPalette(params) : null;
    },
    async drillDown(params) {
      const b = await load();
      return b.drillDown ? b.drillDown(params) : null;
    },
  };
}

export function createOpenDriveDiagramBackend(backends: DiagramBackendHost): DiagramBackend {
  return createLazyDiagramBackend(async () => {
    const { createOpenDriveDiagramBackend: create } = await import("@modelscript/opendrive");
    return create(backends);
  });
}

export function createSspDiagramBackend(backends: DiagramBackendHost): DiagramBackend {
  return createLazyDiagramBackend(async () => {
    const { createSspDiagramBackend: create } = await import("@modelscript/ssp");
    return create(backends);
  });
}

export function createPscadDiagramBackend(backends: DiagramBackendHost): DiagramBackend {
  return createLazyDiagramBackend(async () => {
    const mod = await import("@modelscript/pscad");
    registerPscadDropBuilder(mod.buildPscadComponentDropEdits);
    return mod.createPscadDiagramBackend(withCrossLanguageDrop(backends));
  });
}

export function createPsseDiagramBackend(backends: DiagramBackendHost): DiagramBackend {
  return createLazyDiagramBackend(async () => {
    const { createPsseDiagramBackend: create } = await import("@modelscript/psse");
    return create(withCrossLanguageDrop(backends));
  });
}

export function createSimulinkDiagramBackend(backends: DiagramBackendHost): DiagramBackend {
  return createLazyDiagramBackend(async () => {
    const mod = await import("@modelscript/simulink");
    registerSimulinkDropBuilder(mod.buildSimulinkComponentDropEdits);
    return mod.createSimulinkDiagramBackend(withCrossLanguageDrop(backends));
  });
}

export function createSpiceDiagramBackend(backends: DiagramBackendHost): DiagramBackend {
  return createLazyDiagramBackend(async () => {
    const mod = await import("@modelscript/spice");
    registerSpiceDropBuilder(mod.buildSpiceComponentDropEdits);
    return mod.createSpiceDiagramBackend(withCrossLanguageDrop(backends));
  });
}
