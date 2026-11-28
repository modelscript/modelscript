// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Client-only AntV X6 diagram renderer wrapper for the VitePress Polyglot Sandbox,
 * using the exact same `@modelscript/diagram` engine (`initGraph` + `renderDiagram`)
 * as ModelScript Editor.
 */

export interface SandboxDiagramHandle {
  readonly container: HTMLElement;
  render(data: any, isDark: boolean, language?: string): { nodeCount: number; edgeCount: number };
  setTheme(isDark: boolean): void;
  resize(): void;
  zoomToFit(): void;
  zoomIn(): void;
  zoomOut(): void;
  exportSvg(): string | null;
  dispose(): void;
}

export interface MountSandboxDiagramOptions {
  onAction?: (action: any) => void | Promise<void>;
  onSelect?: (componentId: string | null) => void;
  onShowProperties?: (componentId: string | null, cachedProps?: any, isLoading?: boolean) => void;
  onMessage?: (message: any) => void;
  onUndo?: () => void;
  onRedo?: () => void;
  onAutoLayout?: () => void;
}

export function hasDiagramElements(data: any): boolean {
  if (!data || typeof data !== "object") return false;
  if (Array.isArray(data.nodes) && data.nodes.length > 0) return true;
  if (Array.isArray(data.cells) && data.cells.length > 0) return true;
  return false;
}

export async function mountSandboxDiagram(
  container: HTMLElement,
  initialDark: boolean,
  options?: MountSandboxDiagramOptions,
): Promise<SandboxDiagramHandle> {
  const diagramMod = await import("@modelscript/diagram");
  const { setDiagramOptions, initGraph, renderDiagram, disposeDiagram } = diagramMod;

  let lastData: any = null;
  let lastLanguage: string | undefined;
  let graph: ReturnType<typeof initGraph> = null;
  let fitRafId: number | null = null;
  let lastMeasuredW = 0;
  let lastMeasuredH = 0;

  const ensureInitialized = (isDark: boolean, language?: string) => {
    setDiagramOptions({
      container,
      isDark,
      language,
      preferWebGpu: false,
      onAction: options?.onAction,
      onSelect: options?.onSelect,
      onShowProperties: options?.onShowProperties,
      onMessage: options?.onMessage,
      onUndo: options?.onUndo,
      onRedo: options?.onRedo,
      onAutoLayout: options?.onAutoLayout,
    });
    graph = initGraph(isDark, container);
    return graph;
  };

  ensureInitialized(initialDark);

  const fitGraph = () => {
    const g = graph;
    if (!g || g.disposed || !container.isConnected) return;
    try {
      const w = container.clientWidth;
      const h = container.clientHeight;
      if (w <= 0 || h <= 0) return;
      if (w !== lastMeasuredW || h !== lastMeasuredH) {
        lastMeasuredW = w;
        lastMeasuredH = h;
        g.resize(w, h);
      }
      if (g.getCells().length > 0) {
        g.zoomToFit({ padding: 20, maxScale: 1 });
        g.centerContent();
      }
    } catch {
      // ignore if container is hidden
    }
  };

  const scheduleFit = () => {
    if (fitRafId !== null) cancelAnimationFrame(fitRafId);
    fitRafId = requestAnimationFrame(() => {
      fitRafId = null;
      fitGraph();
    });
  };

  let resizeObserver: ResizeObserver | null = null;
  if (typeof ResizeObserver !== "undefined") {
    resizeObserver = new ResizeObserver((entries) => {
      const rect = entries[0]?.contentRect;
      if (!rect || rect.width <= 0 || rect.height <= 0) return;
      if (Math.abs(rect.width - lastMeasuredW) < 2 && Math.abs(rect.height - lastMeasuredH) < 2) return;
      scheduleFit();
    });
    resizeObserver.observe(container);
  }

  return {
    container,
    render(data: any, isDark: boolean, language?: string) {
      lastData = data;
      lastLanguage = language;
      lastMeasuredW = 0;
      lastMeasuredH = 0;
      const g = ensureInitialized(isDark, language);
      if (g && !g.disposed) {
        const w = container.clientWidth;
        const h = container.clientHeight;
        if (w > 0 && h > 0) {
          lastMeasuredW = w;
          lastMeasuredH = h;
          g.resize(w, h);
        }
      }
      renderDiagram({ ...data, readOnly: false }, isDark);
      scheduleFit();

      const nodeCount = Array.isArray(data?.nodes)
        ? data.nodes.length
        : Array.isArray(data?.cells)
          ? data.cells.filter((c: any) => c?.shape !== "edge" && !c?.source).length
          : 0;
      const edgeCount = Array.isArray(data?.edges)
        ? data.edges.length
        : Array.isArray(data?.cells)
          ? data.cells.filter((c: any) => c?.shape === "edge" || Boolean(c?.source)).length
          : 0;
      return { nodeCount, edgeCount };
    },
    setTheme(isDark: boolean) {
      if (lastData && hasDiagramElements(lastData)) {
        lastMeasuredW = 0;
        lastMeasuredH = 0;
        ensureInitialized(isDark, lastLanguage);
        renderDiagram({ ...lastData, readOnly: false }, isDark);
        scheduleFit();
      } else {
        ensureInitialized(isDark, lastLanguage);
      }
    },
    resize() {
      lastMeasuredW = 0;
      lastMeasuredH = 0;
      fitGraph();
    },
    zoomToFit() {
      fitGraph();
    },
    zoomIn() {
      const g = graph;
      if (!g || g.disposed) return;
      try {
        const cur = g.zoom();
        g.zoom(Math.min(3.5, cur + 0.15), { absolute: true });
      } catch {
        // ignore zoom error
      }
    },
    zoomOut() {
      const g = graph;
      if (!g || g.disposed) return;
      try {
        const cur = g.zoom();
        g.zoom(Math.max(0.15, cur - 0.15), { absolute: true });
      } catch {
        // ignore zoom error
      }
    },
    exportSvg(): string | null {
      const svg = container.querySelector("svg.x6-graph-svg") ?? container.querySelector("svg");
      if (!svg) return null;
      const clone = svg.cloneNode(true) as SVGSVGElement;
      clone.setAttribute("xmlns", "http://www.w3.org/2000/svg");
      clone.setAttribute("xmlns:xlink", "http://www.w3.org/1999/xlink");
      return new XMLSerializer().serializeToString(clone);
    },
    dispose() {
      if (fitRafId !== null) {
        cancelAnimationFrame(fitRafId);
        fitRafId = null;
      }
      resizeObserver?.disconnect();
      resizeObserver = null;
      graph = null;
      try {
        disposeDiagram(container);
      } catch {
        // ignore cleanup errors
      }
    },
  };
}
