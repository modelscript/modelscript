// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Schematic <-> PCB Cross-Probing Event Bus & Coordinate Resolvers.
 *
 * Provides a lightweight pub-sub `CrossProbeChannel` and pure coordinate/target
 * resolvers for bidirectional cross-probing between `InteractiveSchematicCanvas`
 * and `InteractivePcbCanvas`.
 */

import type { ECADPoint, PCBLayout } from "@modelscript/cad/ecad";
import type { SchematicEditorStateSnapshot } from "@modelscript/kicad/schematic-editor";

export interface EcadCrossProbeEvent {
  kind: "component" | "net" | "clear";
  refDes?: string | undefined;
  netName?: string | undefined;
  source: "schematic" | "pcb";
}

export type CrossProbeListener = (event: EcadCrossProbeEvent) => void;

export interface CrossProbeChannel {
  emit(event: EcadCrossProbeEvent): void;
  subscribe(listener: CrossProbeListener): () => void;
  getLastEvent(): EcadCrossProbeEvent | null;
}

/**
 * Creates an in-memory bidirectional cross-probing event bus.
 */
export function createCrossProbeChannel(): CrossProbeChannel {
  const listeners = new Set<CrossProbeListener>();
  let lastEvent: EcadCrossProbeEvent | null = null;

  return {
    emit(event: EcadCrossProbeEvent): void {
      lastEvent = event;
      for (const listener of [...listeners]) {
        listener(event);
      }
    },
    subscribe(listener: CrossProbeListener): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getLastEvent(): EcadCrossProbeEvent | null {
      return lastEvent;
    },
  };
}

function averageCoords(points: readonly (readonly [number, number])[]): ECADPoint | null {
  if (points.length === 0) return null;
  let sx = 0;
  let sy = 0;
  for (const pt of points) {
    sx += pt[0];
    sy += pt[1];
  }
  return { x: sx / points.length, y: sy / points.length };
}

/**
 * Resolves the board-space `(x, y)` center in `layout` for a cross-probe event
 * matching `refDes` (pad centroid or component placement) or `netName` (pads/traces/vias).
 */
export function resolvePcbCrossProbeCenter(event: EcadCrossProbeEvent, layout: PCBLayout): ECADPoint | null {
  if (event.kind === "clear") return null;

  if (event.refDes) {
    const compPads = layout.pads.filter((pad) => pad.component === event.refDes);
    if (compPads.length > 0) {
      return averageCoords(compPads.map((pad) => pad.center));
    }
    const comp = layout.netlist.components.find((c) => c.name === event.refDes);
    if (comp?.placement) {
      return { x: comp.placement.x, y: comp.placement.y };
    }
    const fabPoly = layout.bom?.[event.refDes]?.fabPolygon;
    if (fabPoly && fabPoly.length > 0) {
      return averageCoords(fabPoly);
    }
  }

  if (event.netName) {
    const netPads = layout.pads.filter((pad) => pad.net === event.netName);
    if (netPads.length > 0) {
      return averageCoords(netPads.map((pad) => pad.center));
    }
    const netTraces = layout.traces.filter((tr) => tr.net === event.netName);
    if (netTraces.length > 0) {
      return averageCoords(
        netTraces.map((tr) => [(tr.start[0] + tr.end[0]) * 0.5, (tr.start[1] + tr.end[1]) * 0.5] as const),
      );
    }
    const netVias = layout.vias.filter((via) => via.net === event.netName);
    if (netVias.length > 0) {
      return averageCoords(netVias.map((via) => via.center));
    }
  }

  return null;
}

/**
 * Resolves the schematic-space `(x, y)` center (and optional `refDes`) in `snapshot`
 * for a cross-probe event matching `refDes` or `netName`.
 */
export function resolveSchematicCrossProbeCenter(
  event: EcadCrossProbeEvent,
  snapshot: SchematicEditorStateSnapshot,
): { x: number; y: number; refDes?: string | undefined } | null {
  if (event.kind === "clear") return null;

  if (event.refDes) {
    const sym = snapshot.schematic.symbols.find((s) => s.refDes === event.refDes);
    if (sym) {
      return { x: sym.at[0], y: sym.at[1], refDes: sym.refDes };
    }
  }

  if (event.netName) {
    const label = snapshot.schematic.labels.find((l) => l.name === event.netName);
    if (label) {
      return { x: label.at[0], y: label.at[1] };
    }

    const net = snapshot.netlist.netlist.nets.find((n) => n.id === event.netName);
    if (net) {
      for (const pin of net.pins) {
        const sym = snapshot.schematic.symbols.find((s) => s.refDes === pin.component);
        if (sym) {
          return { x: sym.at[0], y: sym.at[1], refDes: sym.refDes };
        }
      }
    }

    const powerSym = snapshot.schematic.symbols.find(
      (s) => s.value === event.netName || s.libId === `power:${event.netName}`,
    );
    if (powerSym) {
      return { x: powerSym.at[0], y: powerSym.at[1], refDes: powerSym.refDes };
    }
  }

  return null;
}
