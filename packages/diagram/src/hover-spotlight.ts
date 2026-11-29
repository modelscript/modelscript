// SPDX-License-Identifier: AGPL-3.0-or-later

import { ensureDiagramStyles } from "./drop-placeholder.js";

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

/**
 * Zero-chrome optical spotlight controller for diagram component hover:
 * - Injects zero extra SVG boxes, borders, or chrome around component icons
 * - Quietly recedes all other schematic elements (including connections) into a muted blueprint plane
 * - Preserves only the hovered component at full contrast with subtle contour elevation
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
  };

  return { highlight, clear };
}
