// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/epanet — Bidirectional Diagram Backend.
 *
 * Connects EPANET `.inp` / `TableArena` models with the `@modelscript/diagram`
 * interactive canvas, component palette (`EPANET_STD_LIB_COMPONENTS`), and
 * surgical CST/TableArena writeback actions.
 */

import { buildEpanetDiagram } from "@modelscript/diagram/epanet-diagram-builder";
import { EPANET_STD_LIB_COMPONENTS, type EpanetPaletteComponent } from "./catalog/epanet-std-lib.js";
import {
  addEpanetNode,
  addFreehandEpanetPipe,
  connectEpanetLink,
  deleteEpanetElement,
  moveEpanetNode,
  setEpanetLinkVertices,
  updateEpanetTableCell,
} from "./lsp/diagram-writeback.js";
import { parseInp } from "./parser/index.js";
import { solveHydraulics } from "./solver/index.js";

export type EpanetDiagramAction =
  | { type: "move"; nodeId: string; x: number; y: number }
  | { type: "add"; componentId: string; id: string; x: number; y: number }
  | { type: "connect"; componentId: string; id: string; node1: string; node2: string }
  | { type: "setVertices"; linkId: string; vertices: ReadonlyArray<{ x: number; y: number }> }
  | { type: "addFreehandPipe"; points: ReadonlyArray<{ x: number; y: number }>; diameterMm?: number | undefined }
  | { type: "delete"; id: string }
  | { type: "updateProperty"; section: string; rowIndex: number; column: string; value: string };

export function createEpanetDiagramBackend() {
  return {
    getPalette(): readonly EpanetPaletteComponent[] {
      return EPANET_STD_LIB_COMPONENTS;
    },

    getData(source: string) {
      const net = parseInp(source);
      let hyd: ReturnType<typeof solveHydraulics> | undefined;
      try {
        hyd = solveHydraulics(net);
      } catch {
        // fallback to static geometry
      }
      return buildEpanetDiagram({
        ...net,
        junctions: net.junctions.map((j) => ({
          ...j,
          pressure: hyd?.nodePressures.get(j.id),
          head: hyd?.nodeHeads.get(j.id),
        })),
        pipes: net.pipes.map((p) => ({
          ...p,
          flow: hyd?.linkFlows.get(p.id),
          velocity: hyd?.linkVelocities.get(p.id),
        })),
      });
    },

    applyEdit(source: string, action: EpanetDiagramAction): string {
      switch (action.type) {
        case "move":
          return moveEpanetNode(source, action.nodeId, action.x, action.y);
        case "add": {
          const spec = EPANET_STD_LIB_COMPONENTS.find((c) => c.id === action.componentId);
          const sec = spec?.section === "RESERVOIRS" || spec?.section === "TANKS" ? spec.section : "JUNCTIONS";
          return addEpanetNode(source, sec, action.id, action.x, action.y, spec?.defaults);
        }
        case "connect": {
          const spec = EPANET_STD_LIB_COMPONENTS.find((c) => c.id === action.componentId);
          const sec = spec?.section === "PUMPS" || spec?.section === "VALVES" ? spec.section : "PIPES";
          return connectEpanetLink(source, sec, action.id, action.node1, action.node2, spec?.defaults);
        }
        case "setVertices":
          return setEpanetLinkVertices(source, action.linkId, action.vertices);
        case "addFreehandPipe":
          return addFreehandEpanetPipe(source, action.points, { diameterMm: action.diameterMm });
        case "delete":
          return deleteEpanetElement(source, action.id);
        case "updateProperty":
          return updateEpanetTableCell(source, action.section, action.rowIndex, action.column, action.value);
      }
    },
  };
}
