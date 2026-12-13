// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/swmm — Bidirectional Diagram Backend.
 */

import { buildSwmmDiagram } from "@modelscript/diagram/swmm-diagram-builder";
import { SWMM_STD_LIB_COMPONENTS, type SwmmPaletteComponent } from "./catalog/swmm-std-lib.js";
import { addSwmmNode, connectSwmmLink, deleteSwmmElement, moveSwmmNode } from "./lsp/diagram-writeback.js";
import { parseSwmm } from "./parser/swmm-parser.js";
import { solveSwmmHydraulics, type SwmmRoutingResult } from "./solver/hydraulic-solver.js";

export type SwmmDiagramAction =
  | { type: "move"; nodeId: string; x: number; y: number }
  | { type: "add"; componentId: string; id: string; x: number; y: number }
  | { type: "connect"; componentId: string; id: string; node1: string; node2: string }
  | { type: "delete"; id: string };

export function createSwmmDiagramBackend() {
  return {
    getPalette(): readonly SwmmPaletteComponent[] {
      return SWMM_STD_LIB_COMPONENTS;
    },

    getData(source: string) {
      const deck = parseSwmm(source);
      let hyd: SwmmRoutingResult | undefined;
      try {
        hyd = solveSwmmHydraulics(deck);
      } catch {
        // fallback to static geometry
      }
      return buildSwmmDiagram({
        title: deck.title,
        flowUnits: deck.flowUnits,
        junctions: Array.from(deck.junctions.values()).map((j) => {
          const coord = deck.coordinates?.get(j.id);
          return {
            ...j,
            x: coord?.x,
            y: coord?.y,
          };
        }),
        outfalls: Array.from(deck.outfalls.values()).map((o) => {
          const coord = deck.coordinates?.get(o.id);
          return {
            ...o,
            x: coord?.x,
            y: coord?.y,
          };
        }),
        conduits: Array.from(deck.conduits.values()).map((c) => ({
          ...c,
          flowRate: hyd?.conduits.get(c.id)?.flowRate,
          capacityFraction: hyd?.conduits.get(c.id)?.capacityFraction,
        })),
      });
    },

    applyEdit(source: string, action: SwmmDiagramAction): string {
      switch (action.type) {
        case "move":
          return moveSwmmNode(source, action.nodeId, action.x, action.y);
        case "add": {
          const spec = SWMM_STD_LIB_COMPONENTS.find((c) => c.id === action.componentId);
          const sec = spec?.section === "OUTFALLS" || spec?.section === "STORAGE" ? spec.section : "JUNCTIONS";
          return addSwmmNode(source, sec, action.id, action.x, action.y, spec?.defaults);
        }
        case "connect": {
          const spec = SWMM_STD_LIB_COMPONENTS.find((c) => c.id === action.componentId);
          const sec =
            spec?.section === "WEIRS" || spec?.section === "ORIFICES" || spec?.section === "PUMPS"
              ? spec.section
              : "CONDUITS";
          return connectSwmmLink(source, sec, action.id, action.node1, action.node2, spec?.defaults);
        }
        case "delete":
          return deleteSwmmElement(source, action.id);
      }
    },
  };
}
