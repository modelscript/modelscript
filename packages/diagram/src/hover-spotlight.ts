// SPDX-License-Identifier: AGPL-3.0-or-later

import { ensureDiagramStyles, isEphemeralDiagramNode } from "./drop-placeholder.js";

export interface SpotlightCellViewLike {
  container?: Element | null | undefined;
}

export interface SpotlightCellLike {
  id?: string | undefined;
  isNode?: (() => boolean) | undefined;
  isEdge?: (() => boolean) | undefined;
  getSize?: (() => { width?: number | undefined; height?: number | undefined } | undefined) | undefined;
  getSourceCellId?: (() => string) | undefined;
  getTargetCellId?: (() => string) | undefined;
}

export interface SpotlightGraphLike {
  getCellById?: ((id: string) => SpotlightCellLike | null | undefined) | undefined;
  findViewByCell?: ((cell: SpotlightCellLike | string) => SpotlightCellViewLike | null | undefined) | undefined;
  getConnectedEdges?: ((node: SpotlightCellLike | string) => SpotlightCellLike[]) | undefined;
  getEdges?: (() => SpotlightCellLike[]) | undefined;
  getNodes?: (() => SpotlightCellLike[]) | undefined;
  zoom?: (() => number) | undefined;
}

export interface ComponentHoverSpotlightOptions {
  isDark?: boolean | undefined;
  /**
   * Grace delay (ms) when `targetName` is `null` so scrubbing across small vertical margins
   * between sidebar list items glides smoothly without flickering the schematic spotlight.
   * Defaults to 45ms. Use `clear()` for immediate teardown.
   */
  leaveDelayMs?: number | undefined;
}

export interface ComponentHoverSpotlightController {
  highlight(targetName: string | null | undefined, options?: ComponentHoverSpotlightOptions): void;
  clear(): void;
}

const DEFAULT_LEAVE_DELAY_MS = 45;
const TRANSITION_CLEANUP_MS = 220;

function collectConnectedEdges(
  graph: SpotlightGraphLike,
  cell: SpotlightCellLike,
  targetId: string,
): SpotlightCellLike[] {
  if (typeof graph.getConnectedEdges === "function") {
    return graph.getConnectedEdges(cell) ?? [];
  }
  if (typeof graph.getEdges === "function") {
    return graph.getEdges().filter((edge) => {
      const src = edge.getSourceCellId?.() ?? "";
      const tgt = edge.getTargetCellId?.() ?? "";
      return src === targetId || tgt === targetId;
    });
  }
  return [];
}

/**
 * Zero-chrome optical spotlight controller for diagram component hover:
 * - Injects zero extra SVG boxes, borders, or chrome around component icons
 * - Quietly recedes unrelated schematic elements into a muted blueprint plane
 * - Preserves authentic component strokes/labels at full contrast with subtle contour elevation
 * - Keeps connected wires in their native stroke/color and neighbor components softly legible
 * - Bridges sidebar row-gap mouseleave/mouseenter transitions without flicker
 */
export function createComponentHoverSpotlight(
  getContext: () => { container: HTMLElement | null; graph: SpotlightGraphLike | null },
): ComponentHoverSpotlightController {
  let activeRoot: HTMLElement | null = null;
  let highlightedNodeContainer: Element | null = null;
  let connectedContainers: Element[] = [];
  let neighborContainers: Element[] = [];
  let pendingLeaveTimer: ReturnType<typeof setTimeout> | null = null;
  let transitionCleanupTimer: ReturnType<typeof setTimeout> | null = null;

  const cancelLeaveTimer = (): void => {
    if (pendingLeaveTimer !== null) {
      clearTimeout(pendingLeaveTimer);
      pendingLeaveTimer = null;
    }
  };

  const cancelTransitionCleanupTimer = (): void => {
    if (transitionCleanupTimer !== null) {
      clearTimeout(transitionCleanupTimer);
      transitionCleanupTimer = null;
    }
  };

  const clearHighlightedCellsOnly = (): void => {
    if (highlightedNodeContainer) {
      highlightedNodeContainer.classList.remove("modelscript-hover-halo");
      highlightedNodeContainer = null;
    }

    for (const el of connectedContainers) {
      el.classList.remove("modelscript-hover-connected");
    }
    connectedContainers = [];

    for (const el of neighborContainers) {
      el.classList.remove("modelscript-hover-neighbor");
    }
    neighborContainers = [];
  };

  const deactivateSpotlight = (immediate: boolean): void => {
    clearHighlightedCellsOnly();

    if (activeRoot) {
      const rootToClean = activeRoot;
      rootToClean.classList.remove("modelscript-spotlight-active");
      rootToClean.classList.remove("modelscript-spotlight-dark");
      activeRoot = null;

      cancelTransitionCleanupTimer();
      if (immediate) {
        rootToClean.classList.remove("modelscript-spotlight-transition");
      } else {
        transitionCleanupTimer = setTimeout(() => {
          transitionCleanupTimer = null;
          rootToClean.classList.remove("modelscript-spotlight-transition");
        }, TRANSITION_CLEANUP_MS);
      }
    }
  };

  const clear = (): void => {
    cancelLeaveTimer();
    deactivateSpotlight(true);
  };

  const highlight = (targetName: string | null | undefined, options?: ComponentHoverSpotlightOptions): void => {
    cancelLeaveTimer();

    if (!targetName) {
      const delay = options?.leaveDelayMs ?? DEFAULT_LEAVE_DELAY_MS;
      if (delay <= 0) {
        deactivateSpotlight(false);
      } else {
        pendingLeaveTimer = setTimeout(() => {
          pendingLeaveTimer = null;
          deactivateSpotlight(false);
        }, delay);
      }
      return;
    }

    if (typeof document === "undefined") return;

    const { container, graph } = getContext();
    if (!container || !graph) {
      deactivateSpotlight(true);
      return;
    }

    const cell = graph.getCellById?.(targetName);
    if (!cell) {
      deactivateSpotlight(false);
      return;
    }

    const cellView = graph.findViewByCell?.(cell);
    const cellEl = cellView?.container;
    if (!cellEl) {
      deactivateSpotlight(false);
      return;
    }

    ensureDiagramStyles();
    cancelTransitionCleanupTimer();

    if (activeRoot && activeRoot !== container) {
      activeRoot.classList.remove(
        "modelscript-spotlight-active",
        "modelscript-spotlight-dark",
        "modelscript-spotlight-transition",
      );
    }

    clearHighlightedCellsOnly();

    const isDark = Boolean(options?.isDark);
    activeRoot = container;
    container.classList.add("modelscript-spotlight-transition", "modelscript-spotlight-active");
    if (isDark) {
      container.classList.add("modelscript-spotlight-dark");
    } else {
      container.classList.remove("modelscript-spotlight-dark");
    }

    const isEdgeCell = typeof cell.isEdge === "function" && cell.isEdge();
    if (isEdgeCell) {
      cellEl.classList.add("modelscript-hover-connected");
      connectedContainers.push(cellEl);

      for (const endId of [cell.getSourceCellId?.(), cell.getTargetCellId?.()]) {
        if (!endId) continue;
        const endCell = graph.getCellById?.(endId);
        const endEl = endCell ? graph.findViewByCell?.(endCell)?.container : null;
        if (endEl) {
          endEl.classList.add("modelscript-hover-neighbor");
          neighborContainers.push(endEl);
        }
      }
      return;
    }

    cellEl.classList.add("modelscript-hover-halo");
    highlightedNodeContainer = cellEl;

    const targetId = cell.id ?? targetName;
    const connectedEdges = collectConnectedEdges(graph, cell, targetId);
    const connectedEdgeIds = new Set<string>();

    for (const edge of connectedEdges) {
      if (edge.id) connectedEdgeIds.add(edge.id);
      const edgeEl = graph.findViewByCell?.(edge)?.container;
      if (edgeEl) {
        edgeEl.classList.add("modelscript-hover-connected");
        connectedContainers.push(edgeEl);
      }

      const srcId = edge.getSourceCellId?.() ?? "";
      const tgtId = edge.getTargetCellId?.() ?? "";
      const otherId = srcId === targetId ? tgtId : tgtId === targetId ? srcId : "";
      if (otherId && otherId !== targetId) {
        const otherCell = graph.getCellById?.(otherId);
        const otherEl = otherCell ? graph.findViewByCell?.(otherCell)?.container : null;
        if (otherEl) {
          if (otherId.startsWith("solder_dot_")) {
            otherEl.classList.add("modelscript-hover-connected");
            connectedContainers.push(otherEl);
          } else if (!isEphemeralDiagramNode(otherId)) {
            otherEl.classList.add("modelscript-hover-neighbor");
            neighborContainers.push(otherEl);
          }
        }
      }
    }

    // Keep topological T-junction solder dots along connected wires crisp
    if (connectedEdgeIds.size > 0 && typeof graph.getNodes === "function") {
      for (const node of graph.getNodes()) {
        const nid = node.id ?? "";
        if (!nid.startsWith("solder_dot_")) continue;
        let matchesConnectedEdge = false;
        for (const eid of connectedEdgeIds) {
          if (nid.includes(eid)) {
            matchesConnectedEdge = true;
            break;
          }
        }
        if (matchesConnectedEdge) {
          const dotEl = graph.findViewByCell?.(node)?.container;
          if (dotEl) {
            dotEl.classList.add("modelscript-hover-connected");
            connectedContainers.push(dotEl);
          }
        }
      }
    }
  };

  return { highlight, clear };
}
