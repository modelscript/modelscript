// SPDX-License-Identifier: AGPL-3.0-or-later

import type { DiagramPortSignature } from "@modelscript/diagram";
import {
  DiagramApplyEditsParams,
  DiagramDrillDownParams,
  DiagramGetPaletteParams,
  DiagramMethods,
  type DiagramGetDataParams,
  type DiagramValidateConnectionParams,
  type DiagramValidateConnectionResult,
} from "@modelscript/diagram/protocol";
import type {
  cellsToDiagramData as CellsToDiagramDataFn,
  renderPolyglotDiagramToSvg as RenderPolyglotDiagramToSvgFn,
} from "@modelscript/diagram/svg";
import type { SymbolIndex } from "@modelscript/runtime";
import { LspContext } from "../lsp-context.js";
import { globalLanguageRegistry } from "../registry/LanguageRegistry.js";
import { getCompositeName } from "../utils/hierarchy-utils.js";
import { handleApplyCadEdit, type ApplyCadEditParams, type ApplyCadEditResult } from "./cadEditHandler.js";
import { renderCadComponentsToIsoSvg } from "./cadPreviewSvg.js";
import type { CompileStepFromSourcesParams, CompileStepFromSourcesResult } from "./cadStepCompiler.js";
import { dispatchLanguageRequest } from "./languageProtocolRouter.js";

function simpleHash(str: string): number {
  let hash = 5381;
  for (let i = 0; i < str.length; i++) {
    hash = ((hash << 5) + hash + str.charCodeAt(i)) | 0;
  }
  return hash >>> 0;
}

export interface DiagramPreviewItemRequest {
  id: string;
  className?: string | undefined;
  uri?: string | undefined;
  documentText?: string | undefined;
  languageId?: string | undefined;
  diagramType?: string | undefined;
  prefer3d?: boolean | undefined;
}

export interface DiagramPreviewItemResult {
  svg: string;
  nodeCount: number;
  edgeCount: number;
  is3d?: boolean | undefined;
}

interface WorkspaceIndexFqnLookupLike {
  ensureFQNIndexed?: (fqn: string) => void;
  getFileUriForFQN?: (fqn: string) => string | undefined;
  getIndex?: () => SymbolIndex;
  byName?: SymbolIndex["byName"];
  symbols?: SymbolIndex["symbols"];
}

function resolveCstRootNode<T>(
  cachedDocTree: { text?: string; tree?: { rootNode?: unknown } | null } | undefined,
  sourceText: string,
  parseFallback: () => { rootNode?: unknown } | null | undefined,
): T | null {
  const cachedRoot: unknown = cachedDocTree?.text === sourceText ? cachedDocTree?.tree?.rootNode : undefined;
  if (cachedRoot) {
    return cachedRoot as T;
  }
  const parsedRoot: unknown = parseFallback()?.rootNode;
  return parsedRoot ? (parsedRoot as T) : null;
}

interface ComponentPropertyParamLike {
  name?: unknown;
  type?: unknown;
  value?: unknown;
  defaultValue?: unknown;
  isBoolean?: boolean;
  unit?: string;
  description?: string;
  group?: string;
  tab?: string;
}

class BoundedCacheMap<K, V> extends Map<K, V> {
  constructor(private readonly maxEntries: number) {
    super();
  }

  override set(key: K, value: V): this {
    if (this.has(key)) {
      this.delete(key);
    } else if (this.size >= this.maxEntries) {
      const oldest = this.keys().next().value;
      if (oldest !== undefined) {
        this.delete(oldest);
      }
    }
    return super.set(key, value);
  }
}

export const cadComponentsCache: Map<string, { version: string; data: unknown[] }> = new BoundedCacheMap(200);
export const diagramPreviewSvgCache: Map<string, DiagramPreviewItemResult> = new BoundedCacheMap(250);
export { simpleHash };

const LANGUAGE_PREVIEW_EXT: Record<string, string> = {
  modelica: "mo",
  modelscript: "mo",
  sysml2: "sysml",
  sysml: "sysml",
  owl2: "owl",
  pscad: "pscx",
  spice: "sp",
  opendss: "dss",
  psse: "raw",
  urdf: "urdf",
  epanet: "epanet.inp",
  swmm: "swmm.inp",
  scad: "scad",
  step: "step",
};

function makeResponsiveScopedSvg(rawSvg: string, scopePrefix: string): string {
  const safePrefix = scopePrefix.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 32) || "p";
  let svg = rawSvg.replace(
    /<svg\b([^>]*?)\s+width="[^"]*"\s+height="[^"]*"/,
    '<svg$1 width="100%" height="100%" preserveAspectRatio="xMidYMid meet"',
  );
  const defIds = [
    "shadow",
    "grad-cylinder-horizontal",
    "grad-cylinder-vertical",
    "grad-sphere",
    "marker-classic",
    "marker-hollow-triangle",
    "marker-diamond",
    "marker-hollow-diamond",
  ];
  for (const defId of defIds) {
    const nextId = `${defId}-${safePrefix}`;
    svg = svg.replaceAll(`id="${defId}"`, `id="${nextId}"`).replaceAll(`url(#${defId})`, `url(#${nextId})`);
  }
  return svg;
}

function resolvePreviewExtension(languageId?: string): string {
  if (!languageId) return "mo";
  const normalized = languageId.toLowerCase();
  if (LANGUAGE_PREVIEW_EXT[normalized]) {
    return LANGUAGE_PREVIEW_EXT[normalized]!;
  }
  const plugin = globalLanguageRegistry.getPluginById(normalized);
  const firstExt = plugin?.extensions?.[0];
  if (typeof firstExt === "string" && firstExt.length > 0) {
    return firstExt.startsWith(".") ? firstExt.slice(1) : firstExt;
  }
  return "mo";
}

function resolvePreviewUriForItem(context: LspContext, item: DiagramPreviewItemRequest): string {
  if (item.uri && item.uri.trim().length > 0 && item.uri !== "file:///") {
    return item.uri.trim();
  }
  const ext = resolvePreviewExtension(item.languageId);
  if (item.documentText !== undefined) {
    const safeId = item.id.replace(/[^A-Za-z0-9_.-]/g, "_") || "preview";
    return `file:///__open_model_preview_${safeId}__.${ext}`;
  }
  if (item.className) {
    const moIdx = context.workspaceManager.getWorkspaceIndex("modelica") as WorkspaceIndexFqnLookupLike | undefined;
    const sysmlIdx = context.workspaceManager.getWorkspaceIndex("sysml2") as WorkspaceIndexFqnLookupLike | undefined;
    const uw: WorkspaceIndexFqnLookupLike | undefined = context.workspaceManager.unifiedWorkspace;
    uw?.ensureFQNIndexed?.(item.className);
    moIdx?.ensureFQNIndexed?.(item.className);
    sysmlIdx?.ensureFQNIndexed?.(item.className);

    let candidateUri: string | undefined =
      uw?.getFileUriForFQN?.(item.className) ||
      moIdx?.getFileUriForFQN?.(item.className) ||
      sysmlIdx?.getFileUriForFQN?.(item.className);

    if (!candidateUri) {
      const unified: SymbolIndex | undefined = uw?.getIndex?.() ?? moIdx?.getIndex?.();
      if (unified?.byName && unified?.symbols) {
        const shortName = item.className.split(".").pop() || item.className;
        const ids = unified.byName.get(item.className) ?? unified.byName.get(shortName);
        if (ids) {
          for (const id of ids) {
            const sym = unified.symbols.get(id);
            if (
              sym &&
              (getCompositeName(sym, unified) === item.className || sym.name === item.className) &&
              sym.resourceId
            ) {
              candidateUri = sym.resourceId;
              break;
            }
          }
        }
      }
    }

    if (candidateUri) {
      if (candidateUri.endsWith(".sysml") || candidateUri.endsWith(".sysml2") || candidateUri.startsWith("sysml2:")) {
        return candidateUri.endsWith(".sysml") || candidateUri.endsWith(".sysml2")
          ? candidateUri
          : "file:///__library_preview__.sysml";
      }
      if (candidateUri.endsWith(".mo")) {
        return candidateUri;
      }
    }
    return `file:///__library_preview__.${ext}`;
  }
  return `file:///__library_preview__.${ext}`;
}

async function extractCadComponentsForPreview(
  context: LspContext,
  params: {
    uri: string;
    documentText?: string | undefined;
    className?: string | undefined;
    languageId?: string | undefined;
  },
): Promise<unknown[]> {
  const effectiveUri = params.uri.startsWith("modelscript-lib://global")
    ? "file://" + params.uri.substring("modelscript-lib://global".length)
    : params.uri;
  const sourceText =
    params.documentText ??
    context.validationService.lastIndexedText.get(effectiveUri) ??
    context.documentManager.documents.get(effectiveUri)?.getText() ??
    context.documentManager.documentTrees.get(effectiveUri)?.text;
  const version = sourceText != null ? `idx:${sourceText.length}:${simpleHash(sourceText)}` : "unknown";
  const cacheKey = params.className ? `${params.uri}::${params.className}` : params.uri;
  const cached = cadComponentsCache.get(cacheKey);
  if (cached && cached.version === version && version !== "unknown" && cached.data.length > 0) {
    return cached.data;
  }

  try {
    const openDoc = context.documentManager.documents.get(effectiveUri);
    const isEpanetDoc =
      params.languageId === "epanet" ||
      openDoc?.languageId === "epanet" ||
      (effectiveUri.toLowerCase().endsWith(".inp") && Boolean(sourceText && /\[JUNCTIONS\]/i.test(sourceText)));
    if (isEpanetDoc && sourceText) {
      const [{ parseInp, solveHydraulics }, { createMslShapeMesh }] = await Promise.all([
        import("@modelscript/epanet"),
        import("@modelscript/modelica/extensions"),
      ]);
      const net = parseInp(sourceText);
      let hyd: ReturnType<typeof solveHydraulics> | undefined;
      try {
        hyd = solveHydraulics(net);
      } catch {
        // fallback to static elevations
      }
      const coordMap = new Map<string, { x: number; y: number }>();
      for (const c of net.coordinates ?? []) {
        coordMap.set(c.nodeId.toLowerCase(), { x: c.x, y: c.y });
      }
      const rawNodes = [
        ...net.reservoirs.map((r, i) => ({
          id: r.id,
          kind: "reservoir" as const,
          elev: r.totalHead,
          x: coordMap.get(r.id.toLowerCase())?.x ?? -100,
          y: coordMap.get(r.id.toLowerCase())?.y ?? i * 100,
          pressure: 0,
        })),
        ...net.tanks.map((t, i) => ({
          id: t.id,
          kind: "tank" as const,
          elev: t.elevation,
          x: coordMap.get(t.id.toLowerCase())?.x ?? 100,
          y: coordMap.get(t.id.toLowerCase())?.y ?? i * 100,
          pressure: t.initLevel,
        })),
        ...net.junctions.map((j, i) => ({
          id: j.id,
          kind: "junction" as const,
          elev: j.elevation,
          x: coordMap.get(j.id.toLowerCase())?.x ?? (i % 10) * 100,
          y: coordMap.get(j.id.toLowerCase())?.y ?? Math.floor(i / 10) * 100,
          pressure: hyd?.nodePressures.get(j.id) ?? 20,
        })),
      ];
      if (rawNodes.length > 0) {
        let minX = Infinity,
          maxX = -Infinity,
          minY = Infinity,
          maxY = -Infinity,
          minZ = Infinity,
          maxZ = -Infinity;
        for (const n of rawNodes) {
          if (n.x < minX) minX = n.x;
          if (n.x > maxX) maxX = n.x;
          if (n.y < minY) minY = n.y;
          if (n.y > maxY) maxY = n.y;
          if (n.elev < minZ) minZ = n.elev;
          if (n.elev > maxZ) maxZ = n.elev;
        }
        const spanXY = Math.max(1, maxX - minX, maxY - minY);
        const spanZ = Math.max(1, maxZ - minZ);
        const scaleXY = 10.0 / spanXY;
        const scaleZ = 2.5 / spanZ;
        const cx = (minX + maxX) * 0.5;
        const cy = (minY + maxY) * 0.5;
        const nodePos3d = new Map<string, [number, number, number]>();
        const comps: unknown[] = [];

        for (const n of rawNodes) {
          const px = (n.x - cx) * scaleXY;
          const py = (n.elev - minZ) * scaleZ;
          const pz = -(n.y - cy) * scaleXY;
          nodePos3d.set(n.id.toLowerCase(), [px, py, pz]);
        }

        // Prioritize reservoirs, tanks, and a bounded sample of junctions so Three.js PBR stays < 50ms
        const maxJunc = 60;
        const juncStep = Math.max(1, Math.ceil(net.junctions.length / maxJunc));
        const sampledNodes = rawNodes.filter((n, idx) => n.kind !== "junction" || idx % juncStep === 0);

        for (const n of sampledNodes) {
          const [px, py, pz] = nodePos3d.get(n.id.toLowerCase())!;
          const rgba: [number, number, number, number] =
            n.kind === "reservoir"
              ? [0.01, 0.52, 0.78, 1]
              : n.kind === "tank"
                ? [0.05, 0.58, 0.53, 1]
                : n.pressure < 14
                  ? [0.94, 0.27, 0.27, 1]
                  : n.pressure > 50
                    ? [0.23, 0.51, 0.96, 1]
                    : [0.13, 0.77, 0.37, 1];
          const shape = n.kind === "reservoir" ? "box" : n.kind === "tank" ? "cylinder" : "sphere";
          const sz = n.kind === "junction" ? 0.14 : 0.35;
          comps.push({
            name: n.id,
            cad: `CAD(uri="procedural://msl/${shape}", position={${px.toFixed(3)}, ${py.toFixed(3)}, ${pz.toFixed(3)}}, scale={${sz}, ${sz}, ${sz}})`,
            shapeType: shape,
            proceduralMesh: createMslShapeMesh(shape, 0, rgba),
            defaults: { position: [px, py, pz], length: sz, width: sz, height: sz },
          });
        }
        const sortedPipes = [...net.pipes].sort((a, b) => b.diameter - a.diameter).slice(0, 80);
        for (const p of sortedPipes) {
          const a = nodePos3d.get(p.node1.toLowerCase());
          const b = nodePos3d.get(p.node2.toLowerCase());
          if (!a || !b) continue;
          const mx = (a[0] + b[0]) * 0.5;
          const my = (a[1] + b[1]) * 0.5;
          const mz = (a[2] + b[2]) * 0.5;
          const dx = b[0] - a[0];
          const dy = b[1] - a[1];
          const dz = b[2] - a[2];
          const len = Math.max(0.05, Math.hypot(dx, dy, dz));
          comps.push({
            name: p.id,
            cad: `CAD(uri="procedural://msl/cylinder", position={${mx.toFixed(3)}, ${my.toFixed(3)}, ${mz.toFixed(3)}}, scale={${len.toFixed(3)}, 0.05, 0.05})`,
            shapeType: "cylinder",
            proceduralMesh: createMslShapeMesh("cylinder", 0, [0.22, 0.74, 0.97, 0.9]),
            defaults: {
              position: [mx, my, mz],
              r_shape: [dx, dy, dz],
              lengthDirection: [dx / len, dy / len, dz / len],
              length: len,
              width: 0.05,
              height: 0.05,
            },
          });
        }
        cadComponentsCache.set(cacheKey, { version, data: comps });
        return comps;
      }
    }
    await context.parserService?.ensureLanguageParserLoaded?.(params.languageId || openDoc?.languageId || effectiveUri);
    if (effectiveUri.toLowerCase().endsWith(".mo") && sourceText?.includes("uses")) {
      await context.parserService?.syncDocumentLibraryVersions?.(effectiveUri, sourceText);
    }
    let usedCstFallback = false;
    let data = await dispatchLanguageRequest<unknown[]>(
      context,
      "modelscript/getCadComponents",
      params.uri,
      params,
      [],
    );
    if ((!Array.isArray(data) || data.length === 0) && effectiveUri.toLowerCase().endsWith(".mo") && sourceText) {
      usedCstFallback = true;
      try {
        const { extractModelicaCadAnnotationsFromCst } = await import("@modelscript/modelica/document-queries");
        const cachedDocTree = context.documentManager.documentTrees.get(effectiveUri);
        const rootNode = resolveCstRootNode<Parameters<typeof extractModelicaCadAnnotationsFromCst>[0]>(
          cachedDocTree,
          sourceText,
          () => context.parserService.getParser("modelica")?.parse(sourceText),
        );
        if (rootNode) {
          const cstEntries = extractModelicaCadAnnotationsFromCst(rootNode, sourceText).filter(
            (entry) => entry.kind === "multibody",
          );
          if (cstEntries.length > 0) {
            const { createModelicaResourceResolver, createMslShapeMesh, resolveExternalCadMesh } =
              await import("@modelscript/modelica/extensions");
            const sharedFs =
              (context.workspaceManager as { fs?: unknown } | undefined)?.fs ??
              (context.state?.sharedContext as { fs?: unknown } | undefined)?.fs ??
              (context.parserService?.sharedContext as { fs?: unknown } | undefined)?.fs ??
              (context.parserService as { sharedFs?: unknown } | undefined)?.sharedFs;
            const resolveResource = createModelicaResourceResolver({
              openDocuments: context.documentManager.documents,
              fs: sharedFs as Parameters<typeof createModelicaResourceResolver>[0]["fs"],
              documentUri: effectiveUri,
            });
            data = cstEntries.map((entry) => {
              const rawShape = (entry.shapeType || "box").trim();
              const shape = rawShape.toLowerCase();
              const rawColor = Array.isArray(entry.modifiers?.["color"])
                ? (entry.modifiers["color"] as number[])
                : undefined;
              const rgba: [number, number, number, number] =
                rawColor && rawColor.length >= 3
                  ? (() => {
                      const is255 = rawColor[0]! > 1 || rawColor[1]! > 1 || rawColor[2]! > 1;
                      const s = is255 ? 255 : 1;
                      return [
                        Math.min(1, Math.max(0, rawColor[0]! / s)),
                        Math.min(1, Math.max(0, rawColor[1]! / s)),
                        Math.min(1, Math.max(0, rawColor[2]! / s)),
                        1.0,
                      ];
                    })()
                  : [0, 128 / 255, 1.0, 1.0];
              const extra = typeof entry.modifiers?.["extra"] === "number" ? (entry.modifiers["extra"] as number) : 0;
              const pos = Array.isArray(entry.modifiers?.["r"]) ? (entry.modifiers["r"] as number[]) : [0, 0, 0];
              const length =
                typeof entry.modifiers?.["length"] === "number" ? (entry.modifiers["length"] as number) : 0.5;
              const width = typeof entry.modifiers?.["width"] === "number" ? (entry.modifiers["width"] as number) : 0.1;
              const height =
                typeof entry.modifiers?.["height"] === "number" ? (entry.modifiers["height"] as number) : width;
              const isExternalUri =
                shape.startsWith("modelica://") ||
                shape.startsWith("file://") ||
                shape.startsWith("memfs://") ||
                shape.endsWith(".stl") ||
                shape.endsWith(".obj");
              const resolvedExternal = isExternalUri
                ? resolveExternalCadMesh(rawShape, rgba, resolveResource)
                : undefined;
              const proceduralMesh =
                resolvedExternal && !resolvedExternal.unresolvedExternalUri
                  ? resolvedExternal.proceduralMesh
                  : createMslShapeMesh(shape, extra, rgba);
              return {
                name: entry.name,
                cad: `CAD(uri="${isExternalUri ? rawShape : `procedural://msl/${shape}`}", position={${pos.slice(0, 3).join(", ")}}, scale={${length}, ${width}, ${height}})`,
                shapeType: rawShape,
                proceduralMesh,
                defaults: {
                  ...entry.modifiers,
                  position: [pos[0] ?? 0, pos[1] ?? 0, pos[2] ?? 0],
                  scale: [length, width, height],
                },
                dynamicBindings: [],
              };
            });
          }
        }
      } catch {
        // Best-effort Modelica CST CAD fallback
      }
    }
    if (!usedCstFallback && version !== "unknown" && Array.isArray(data) && data.length > 0) {
      cadComponentsCache.set(cacheKey, { version, data });
    }
    return Array.isArray(data) ? data : [];
  } catch (e: unknown) {
    const msg = e instanceof Error ? e.message : String(e);
    context.connection.console.error(`[cad] Error extracting CAD components: ${msg}`);
    return [];
  }
}

export function registerDiagramHandlers(context: LspContext) {
  context.connection.onRequest(
    DiagramMethods.getData,
    async (params: {
      uri: string;
      className?: string | undefined;
      diagramType?: string | undefined;
      sidecarContent?: string | undefined;
      documentText?: string | undefined;
      psseOptions?: DiagramGetDataParams["psseOptions"];
    }) => {
      return await context.diagramService.handleGetDiagramData(params);
    },
  );

  context.connection.onRequest(
    DiagramMethods.getComponentProperties,
    async (params: { uri: string; componentName: string; className?: string | undefined }) => {
      return await context.diagramService.getDiagramDispatch().getComponentProperties(params);
    },
  );

  context.connection.onRequest("modelscript/generateMultiBody", async (params: { uri: string }) => {
    return await dispatchLanguageRequest(context, "modelscript/generateMultiBody", params.uri, params);
  });

  context.connection.onRequest("modelscript/exportShapeToStep", async (params: { uri: string; className: string }) => {
    return await dispatchLanguageRequest(context, "modelscript/exportShapeToStep", params.uri, params);
  });

  context.connection.onRequest("modelscript/flattenStudy", async (params: { uri: string; className: string }) => {
    return await dispatchLanguageRequest(context, "modelscript/flattenStudy", params.uri, params);
  });

  context.connection.onRequest(
    "modelscript/getDiagramData",
    async (params: {
      uri: string;
      className?: string | undefined;
      diagramType?: string | undefined;
      documentText?: string | undefined;
      psseOptions?: DiagramGetDataParams["psseOptions"];
    }) => await context.diagramService.handleGetDiagramData(params),
  );

  context.connection.onRequest(
    "modelscript/getDiagramPreviewSvgs",
    async (params: {
      items: DiagramPreviewItemRequest[];
      isDark?: boolean | undefined;
    }): Promise<{ previews: Record<string, DiagramPreviewItemResult> }> => {
      const previews: Record<string, DiagramPreviewItemResult> = {};
      if (!Array.isArray(params?.items) || params.items.length === 0) {
        return { previews };
      }
      const isDark = Boolean(params.isDark);
      const bg = isDark ? "#0d131f" : "#f8fafc";

      for (const item of params.items) {
        if (!item?.id) continue;
        try {
          const targetUri = resolvePreviewUriForItem(context, item);
          const textSig =
            item.documentText !== undefined ? `txt:${item.documentText.length}:${simpleHash(item.documentText)}` : "";
          const modeSig = item.prefer3d ? "3d" : "2d";
          const cacheKey = `${isDark ? "dark" : "light"}|${modeSig}|${targetUri}|${item.className ?? ""}|${item.diagramType ?? ""}|${textSig}`;
          const hit = diagramPreviewSvgCache.get(cacheKey);
          if (hit) {
            previews[item.id] = hit;
            continue;
          }

          await context.parserService?.ensureLanguageParserLoaded?.(item.languageId || targetUri);

          if (item.prefer3d) {
            const cadComps = await extractCadComponentsForPreview(context, {
              uri: targetUri,
              documentText: item.documentText,
              className: item.className,
              languageId: item.languageId,
            });
            if (cadComps.length > 0) {
              const isYUp = targetUri.toLowerCase().endsWith(".mo") || item.languageId?.toLowerCase() === "modelica";
              const svg3d = renderCadComponentsToIsoSvg(cadComps, {
                isDark,
                isYUp,
              });
              if (svg3d) {
                const result3d: DiagramPreviewItemResult = {
                  svg: svg3d,
                  nodeCount: cadComps.length,
                  edgeCount: 0,
                  is3d: true,
                };
                if (diagramPreviewSvgCache.size > 250) {
                  const oldest = diagramPreviewSvgCache.keys().next().value;
                  if (oldest !== undefined) diagramPreviewSvgCache.delete(oldest);
                }
                diagramPreviewSvgCache.set(cacheKey, result3d);
                previews[item.id] = result3d;
                continue;
              }
            }
          }

          const rawData = await context.diagramService.handleGetDiagramData({
            uri: targetUri,
            className: item.className,
            diagramType: item.diagramType,
            documentText: item.documentText,
          });

          const { cellsToDiagramData, renderPolyglotDiagramToSvg } = await import("@modelscript/diagram/svg");
          const normalizedData =
            rawData && !Array.isArray(rawData.nodes) && Array.isArray(rawData.cells)
              ? cellsToDiagramData({ cells: rawData.cells as Parameters<typeof CellsToDiagramDataFn>[0]["cells"] })
              : rawData;

          const realNodes = Array.isArray(normalizedData?.nodes)
            ? normalizedData.nodes.filter(
                (n) =>
                  n &&
                  typeof n.id === "string" &&
                  !n.id.startsWith("__") &&
                  !n.id.startsWith("solder_dot_") &&
                  !n.id.startsWith("wire_crossing_"),
              )
            : [];

          if (realNodes.length === 0) {
            continue;
          }

          const edgeCount = Array.isArray(normalizedData?.edges) ? normalizedData.edges.length : 0;
          const scopePrefix = `${simpleHash(cacheKey)}`;
          const rawSvg = renderPolyglotDiagramToSvg(
            normalizedData as Parameters<typeof RenderPolyglotDiagramToSvgFn>[0],
            {
              theme: isDark ? "dark" : "light",
              padding: 26,
              background: bg,
              idPrefix: scopePrefix,
            },
          );
          const svg = makeResponsiveScopedSvg(rawSvg, scopePrefix);
          const result: DiagramPreviewItemResult = {
            svg,
            nodeCount: realNodes.length,
            edgeCount,
          };
          if (diagramPreviewSvgCache.size > 250) {
            const oldest = diagramPreviewSvgCache.keys().next().value;
            if (oldest !== undefined) diagramPreviewSvgCache.delete(oldest);
          }
          diagramPreviewSvgCache.set(cacheKey, result);
          previews[item.id] = result;
        } catch (e: unknown) {
          const msg = e instanceof Error ? e.message : String(e);
          context.connection.console.warn?.(
            `[diagram-preview] Could not render preview for '${item.className ?? item.uri ?? item.id}': ${msg}`,
          );
        }
      }

      return { previews };
    },
  );

  context.connection.onRequest(
    "modelscript/getComponentProperties",
    async (params: { uri: string; componentName: string; className?: string | undefined }) => {
      try {
        const dispatch = context.diagramService.getDiagramDispatch();
        if (typeof dispatch?.getComponentProperties === "function") {
          return await dispatch.getComponentProperties(params);
        }
      } catch {
        // ignore
      }

      const classInstance = context.workspaceManager.resolveClassInstance(params.uri, params.className);
      if (!classInstance) return null;

      const buildProps = context.diagramService.modelicaDiagramOps?.buildComponentProperties;
      if (typeof buildProps === "function") {
        try {
          return buildProps(classInstance, params.componentName);
        } catch (e: unknown) {
          const msg = e instanceof Error ? e.message : String(e);
          const stack = e instanceof Error ? (e.stack ?? "") : "";
          context.connection.console.error(`[diagram] Error building component properties: ${msg}\n  ${stack}`);
        }
      }
      return null;
    },
  );

  context.connection.onRequest(
    "modelscript/getCadComponents",
    async (params: { uri: string; documentText?: string | undefined; className?: string | undefined }) => {
      return await extractCadComponentsForPreview(context, params);
    },
  );

  context.connection.onRequest(
    "modelscript/getCameraTour",
    async (params: { uri: string; documentText?: string | undefined }) => {
      const effectiveUri = params.uri.startsWith("modelscript-lib://global")
        ? "file://" + params.uri.substring("modelscript-lib://global".length)
        : params.uri;
      const sourceText =
        params.documentText ??
        context.validationService.lastIndexedText.get(effectiveUri) ??
        context.documentManager.documents.get(effectiveUri)?.getText() ??
        context.documentManager.documentTrees.get(effectiveUri)?.text;
      if (!sourceText || !sourceText.trim()) return null;

      const lowerUri = effectiveUri.toLowerCase();
      const fileName = effectiveUri.split("/").pop() || "scene";

      try {
        if (/\.(gds|gdsii|gdt)$/i.test(lowerUri)) {
          const { extractGdsiiCameraTour } = await import("@modelscript/gdsii/cad");
          return extractGdsiiCameraTour(sourceText);
        }
        if (/\.urdf$/i.test(lowerUri)) {
          const { parseUrdf, urdfToCameraTour } = await import("@modelscript/urdf");
          return urdfToCameraTour(parseUrdf(sourceText));
        }
        if (/\.(usda|usdc|usd)$/i.test(lowerUri)) {
          const { extractUsdCadComponents, extractUsdCameraTour } = await import("@modelscript/usd");
          const comps = extractUsdCadComponents(sourceText);
          return extractUsdCameraTour(comps, fileName);
        }
        if (/\.(nc|gcode|ngc|tap|cnc)$/i.test(lowerUri)) {
          const { simulateToolpath, toolpathToCameraTour } = await import("@modelscript/gcode");
          return toolpathToCameraTour(simulateToolpath(sourceText), fileName);
        }
        if (/\.dem$/i.test(lowerUri)) {
          const { buildTerrainCameraTour, parseUsgsDem } = await import("@modelscript/usgs-dem");
          return buildTerrainCameraTour(parseUsgsDem(sourceText));
        }
        if (/\.kicad_pcb$/i.test(lowerUri)) {
          const { kicadBoardToCameraTour, parseKiCadBoard } = await import("@modelscript/kicad");
          return kicadBoardToCameraTour(parseKiCadBoard(sourceText));
        }
        if (/\.cif$/i.test(lowerUri)) {
          const { cifLayoutToCameraTour, flattenCifLayout, parseCif } = await import("@modelscript/cif");
          return cifLayoutToCameraTour(flattenCifLayout(parseCif(sourceText)), fileName);
        }
        if (/\.(mcnp|mcnp5|mcnp6)$/i.test(lowerUri)) {
          const { mcnpDeckToCameraTour, parseMcnpDeck } = await import("@modelscript/mcnp");
          return mcnpDeckToCameraTour(parseMcnpDeck(sourceText));
        }
        return null;
      } catch (e: unknown) {
        const msg = e instanceof Error ? e.message : String(e);
        context.connection.console.warn(`[cad] Error generating camera tour: ${msg}`);
        return null;
      }
    },
  );

  context.connection.onRequest(
    "modelscript/getCadFeatureTree",
    async (params: { uri: string; documentText?: string | undefined }) => {
      try {
        const effectiveUri = params.uri.startsWith("modelscript-lib://global")
          ? "file://" + params.uri.substring("modelscript-lib://global".length)
          : params.uri;
        const lowerUri = effectiveUri.toLowerCase();
        const isScad = lowerUri.endsWith(".scad");
        const isMsx = lowerUri.endsWith(".msx") || lowerUri.endsWith(".modelscript");
        if (!isScad && !isMsx) {
          return [];
        }
        const cachedDocTree = context.documentManager.documentTrees.get(effectiveUri);
        const sourceText =
          params.documentText ??
          context.validationService.lastIndexedText.get(effectiveUri) ??
          context.documentManager.documents.get(effectiveUri)?.getText() ??
          cachedDocTree?.text ??
          "";
        if (!sourceText.trim()) return [];

        if (isMsx) {
          const { extractModelScriptFeatureTimeline, ModelScriptCompiler } = await import("@modelscript/modelscript");
          const compiler = new ModelScriptCompiler();
          await compiler.init();
          const tree = compiler.parse(sourceText);
          try {
            const timeline = extractModelScriptFeatureTimeline(
              sourceText,
              tree.rootNode as Parameters<typeof extractModelScriptFeatureTimeline>[1],
            );
            return timeline.map((item) => ({
              id: item.id,
              kind: "primitive",
              op: item.op,
              label: item.name,
              line: item.line,
              startOffset: item.startOffset,
              endOffset: item.endOffset,
              opOffset: item.startOffset,
              modifier: item.suppressed ? "*" : null,
              suppressed: item.suppressed,
              children: [],
            }));
          } finally {
            (tree as { delete?: () => void }).delete?.();
          }
        }

        const { buildScadFeatureTreeFromCst, getScadParser } = await import("@modelscript/scad");
        // Reuse the already-parsed WASM GLR CST when the text matches; otherwise parse via WASM GLR parser.
        let rootNode = resolveCstRootNode<Parameters<typeof buildScadFeatureTreeFromCst>[0]>(
          cachedDocTree,
          sourceText,
          () => null,
        );
        if (!rootNode) {
          const parser = await getScadParser();
          rootNode = resolveCstRootNode<Parameters<typeof buildScadFeatureTreeFromCst>[0]>(undefined, sourceText, () =>
            parser.parse(sourceText),
          );
        }
        return rootNode ? buildScadFeatureTreeFromCst(rootNode, sourceText) : [];
      } catch (e: unknown) {
        const msg = e instanceof Error ? e.message : String(e);
        context.connection.console.error(`[cad] Error extracting CAD feature tree from CST: ${msg}`);
        return [];
      }
    },
  );

  context.connection.onRequest(
    "modelscript/getCadParameters",
    async (params: { uri: string; documentText?: string | undefined }) => {
      try {
        const effectiveUri = params.uri.startsWith("modelscript-lib://global")
          ? "file://" + params.uri.substring("modelscript-lib://global".length)
          : params.uri;
        const lowerUri = effectiveUri.toLowerCase();
        if (!lowerUri.endsWith(".msx") && !lowerUri.endsWith(".modelscript")) {
          return [];
        }
        const cachedDocTree = context.documentManager.documentTrees.get(effectiveUri);
        const sourceText =
          params.documentText ??
          context.validationService.lastIndexedText.get(effectiveUri) ??
          context.documentManager.documents.get(effectiveUri)?.getText() ??
          cachedDocTree?.text ??
          "";
        if (!sourceText.trim()) return [];
        const { extractModelScriptParameters, ModelScriptCompiler } = await import("@modelscript/modelscript");
        const compiler = new ModelScriptCompiler();
        await compiler.init();
        const tree = compiler.parse(sourceText);
        try {
          return extractModelScriptParameters(
            sourceText,
            tree.rootNode as Parameters<typeof extractModelScriptParameters>[1],
          );
        } finally {
          (tree as { delete?: () => void }).delete?.();
        }
      } catch (e: unknown) {
        const msg = e instanceof Error ? e.message : String(e);
        context.connection.console.error(`[cad] Error extracting CAD parameters: ${msg}`);
        return [];
      }
    },
  );

  context.connection.onRequest(
    "modelscript/getDocumentParameters",
    async (params: { uri: string; documentText?: string | undefined }) => {
      try {
        const effectiveUri = params.uri.startsWith("modelscript-lib://global")
          ? "file://" + params.uri.substring("modelscript-lib://global".length)
          : params.uri;
        const lowerUri = effectiveUri.toLowerCase();
        const cachedDocTree = context.documentManager.documentTrees.get(effectiveUri);
        const sourceText =
          params.documentText ??
          context.validationService.lastIndexedText.get(effectiveUri) ??
          context.documentManager.documents.get(effectiveUri)?.getText() ??
          cachedDocTree?.text ??
          "";
        if (!sourceText.trim()) return [];

        if (lowerUri.endsWith(".scad")) {
          const { extractScadParametersFromCst, getScadParser } = await import("@modelscript/scad");
          let rootNode = resolveCstRootNode<Parameters<typeof extractScadParametersFromCst>[0]>(
            cachedDocTree,
            sourceText,
            () => null,
          );
          if (!rootNode) {
            const parser = await getScadParser();
            rootNode = resolveCstRootNode<Parameters<typeof extractScadParametersFromCst>[0]>(
              undefined,
              sourceText,
              () => parser.parse(sourceText),
            );
          }
          return rootNode ? extractScadParametersFromCst(rootNode, sourceText) : [];
        }

        if (lowerUri.endsWith(".mo")) {
          const { extractModelicaParametersFromCst } = await import("@modelscript/modelica/document-queries");
          const rootNode = resolveCstRootNode<Parameters<typeof extractModelicaParametersFromCst>[0]>(
            cachedDocTree,
            sourceText,
            () => context.parserService.getParser("modelica")?.parse(sourceText),
          );
          return rootNode ? extractModelicaParametersFromCst(rootNode, sourceText) : [];
        }

        return [];
      } catch (e: unknown) {
        const msg = e instanceof Error ? e.message : String(e);
        context.connection.console.error(`[diagram] Error extracting document parameters from CST: ${msg}`);
        return [];
      }
    },
  );

  context.connection.onRequest(
    "modelscript/getPrimaryClassName",
    async (params: { uri: string; documentText?: string | undefined }) => {
      try {
        const effectiveUri = params.uri.startsWith("modelscript-lib://global")
          ? "file://" + params.uri.substring("modelscript-lib://global".length)
          : params.uri;
        if (!effectiveUri.toLowerCase().endsWith(".mo")) {
          return { className: null };
        }
        const cachedDocTree = context.documentManager.documentTrees.get(effectiveUri);
        const sourceText =
          params.documentText ??
          context.validationService.lastIndexedText.get(effectiveUri) ??
          context.documentManager.documents.get(effectiveUri)?.getText() ??
          cachedDocTree?.text ??
          "";
        if (!sourceText.trim()) return { className: null };

        const { extractPrimaryModelicaClassNameFromCst } = await import("@modelscript/modelica/document-queries");
        const rootNode = resolveCstRootNode<Parameters<typeof extractPrimaryModelicaClassNameFromCst>[0]>(
          cachedDocTree,
          sourceText,
          () => context.parserService.getParser("modelica")?.parse(sourceText),
        );
        return { className: rootNode ? extractPrimaryModelicaClassNameFromCst(rootNode, sourceText) : null };
      } catch (e: unknown) {
        const msg = e instanceof Error ? e.message : String(e);
        context.connection.console.error(`[diagram] Error extracting primary class name from CST: ${msg}`);
        return { className: null };
      }
    },
  );

  context.connection.onRequest(DiagramMethods.applyEdits, async (params: DiagramApplyEditsParams) => {
    const result = await context.diagramService.getDiagramDispatch().applyEdits(params);
    if (result?.sidecarUri && typeof result.sidecarContent === "string") {
      try {
        const isNodeRuntime = typeof process !== "undefined" && Boolean(process.versions?.node);
        if (isNodeRuntime && result.sidecarUri.startsWith("file://")) {
          const fs = await import("node:fs");
          const path = await import("node:path");
          const { fileURLToPath } = await import("node:url");
          if (
            typeof fileURLToPath === "function" &&
            typeof fs.promises?.mkdir === "function" &&
            typeof fs.promises?.writeFile === "function"
          ) {
            const filePath = fileURLToPath(result.sidecarUri);
            await fs.promises.mkdir(path.dirname(filePath), { recursive: true });
            await fs.promises.writeFile(filePath, result.sidecarContent, "utf-8");
          }
        }
        context.diagramService.deleteCacheForUri(params.uri);
        context.diagramService.deleteCacheForUri(result.sidecarUri);
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        context.connection.console.warn(`[diagram] Failed to persist sidecar ${result.sidecarUri}: ${msg}`);
      }
    }
    return result;
  });

  context.connection.onRequest(DiagramMethods.getPalette, async (params: DiagramGetPaletteParams) => {
    return await context.diagramService.getDiagramDispatch().getPalette(params);
  });

  context.connection.onRequest(DiagramMethods.drillDown, async (params: DiagramDrillDownParams) => {
    return await context.diagramService.getDiagramDispatch().drillDown(params);
  });

  context.connection.onRequest(
    DiagramMethods.validateConnection,
    async (params: DiagramValidateConnectionParams): Promise<DiagramValidateConnectionResult> => {
      try {
        const dispatch = context.diagramService.getDiagramDispatch();
        const data = await dispatch.getData({
          uri: params.uri,
          className: params.className,
          diagramType: params.diagramType,
        });
        const nodes = Array.isArray(data?.nodes) ? data.nodes : [];
        const findNode = (id: string) =>
          nodes.find((n: { id?: string; name?: string }) => n.id === id || n.name === id) as
            | {
                id?: string;
                label?: string;
                properties?: { className?: string };
                ports?: { items?: Record<string, unknown>[] } | Record<string, unknown>[];
              }
            | undefined;
        const findPort = (node: ReturnType<typeof findNode>, portId?: string): Record<string, unknown> | undefined => {
          if (!node?.ports || !portId) return undefined;
          const items = Array.isArray(node.ports) ? node.ports : node.ports.items;
          if (!Array.isArray(items)) return undefined;
          return items.find((p) => p?.["id"] === portId || p?.["name"] === portId);
        };

        const srcNode = findNode(params.sourceNode);
        const tgtNode = findNode(params.targetNode);
        const srcPort = findPort(srcNode, params.sourcePort);
        const tgtPort = findPort(tgtNode, params.targetPort);

        const uriLower = (params.uri ?? "").toLowerCase();
        const inferredLang =
          params.languageId ??
          (uriLower.endsWith(".sysml") ? "sysml2" : uriLower.endsWith(".mo") ? "modelica" : undefined);

        const { evaluateModelScriptPortCompatibility } = await import("@modelscript/diagram");
        const compat = evaluateModelScriptPortCompatibility(
          {
            nodeId: params.sourceNode,
            portId: params.sourcePort || "out",
            connectorType: typeof srcPort?.["connectorType"] === "string" ? srcPort["connectorType"] : undefined,
            portSignature:
              srcPort?.["portSignature"] && typeof srcPort["portSignature"] === "object"
                ? (srcPort["portSignature"] as DiagramPortSignature)
                : undefined,
            domain: typeof srcPort?.["domain"] === "string" ? srcPort["domain"] : undefined,
            direction:
              typeof srcPort?.["direction"] === "string"
                ? srcPort["direction"]
                : typeof srcPort?.["group"] === "string"
                  ? srcPort["group"]
                  : undefined,
            isConjugated: typeof srcPort?.["isConjugated"] === "boolean" ? srcPort["isConjugated"] : undefined,
            nodeClassName: srcNode?.properties?.className,
            nodeLabel: srcNode?.label,
          },
          {
            nodeId: params.targetNode,
            portId: params.targetPort || "in",
            connectorType: typeof tgtPort?.["connectorType"] === "string" ? tgtPort["connectorType"] : undefined,
            portSignature:
              tgtPort?.["portSignature"] && typeof tgtPort["portSignature"] === "object"
                ? (tgtPort["portSignature"] as DiagramPortSignature)
                : undefined,
            domain: typeof tgtPort?.["domain"] === "string" ? tgtPort["domain"] : undefined,
            direction:
              typeof tgtPort?.["direction"] === "string"
                ? tgtPort["direction"]
                : typeof tgtPort?.["group"] === "string"
                  ? tgtPort["group"]
                  : undefined,
            isConjugated: typeof tgtPort?.["isConjugated"] === "boolean" ? tgtPort["isConjugated"] : undefined,
            nodeClassName: tgtNode?.properties?.className,
            nodeLabel: tgtNode?.label,
          },
          { allowSameNode: true, languageId: inferredLang },
        );
        return compat;
      } catch (err) {
        context.connection.console.warn?.(
          `[diagram] validateConnection fallback: ${err instanceof Error ? err.message : String(err)}`,
        );
        return { compatible: true };
      }
    },
  );

  context.connection.onRequest(
    "modelscript/getStepMeshes",
    async (params: { uri: string; documentText?: string }): Promise<unknown[]> => {
      return await dispatchLanguageRequest<unknown[]>(context, "modelscript/getStepMeshes", params.uri, params, []);
    },
  );

  context.connection.onRequest(
    "modelscript/compileStepFromSources",
    async (params: CompileStepFromSourcesParams): Promise<CompileStepFromSourcesResult> => {
      const { compileStepFromSources } = await import("./cadStepCompiler.js");
      return compileStepFromSources(params);
    },
  );

  context.connection.onRequest(
    "modelscript/applyCadEdit",
    async (params: ApplyCadEditParams): Promise<ApplyCadEditResult> => {
      return handleApplyCadEdit(context, params);
    },
  );

  context.connection.onRequest(
    DiagramMethods.getPropertySchema,
    async (params: { uri: string; componentName: string; className?: string | undefined }) => {
      try {
        const dispatch = context.diagramService.getDiagramDispatch();
        const props =
          typeof dispatch?.getComponentProperties === "function" ? await dispatch.getComponentProperties(params) : null;
        if (!props) {
          return {
            componentName: params.componentName,
            className: params.className ?? "",
            properties: [],
          };
        }
        const rawParams: ComponentPropertyParamLike[] = Array.isArray(props.parameters)
          ? (props.parameters as ComponentPropertyParamLike[])
          : [];
        const properties = rawParams.map((p) => {
          const val = p.value ?? p.defaultValue ?? "";
          let inferredType = "string";
          if (p.isBoolean || val === "true" || val === "false") {
            inferredType = "boolean";
          } else if (
            typeof val === "number" ||
            (typeof val === "string" && val.trim() !== "" && !Number.isNaN(Number(val)))
          ) {
            inferredType = "number";
          }
          return {
            name: String(p.name ?? ""),
            type: typeof p.type === "string" ? p.type : inferredType,
            value: val,
            unit: p.unit,
            description: p.description,
            group: p.group ?? p.tab ?? "Parameters",
          };
        });
        return {
          componentName: props.name ?? params.componentName,
          className: props.className ?? params.className ?? "",
          description: props.description,
          properties,
          ...(props.schema ? { schema: props.schema } : {}),
        };
      } catch (e: unknown) {
        const msg = e instanceof Error ? e.message : String(e);
        context.connection.console.warn?.(
          `[diagram] Error building property schema for '${params.componentName}': ${msg}`,
        );
        return {
          componentName: params.componentName,
          className: params.className ?? "",
          properties: [],
        };
      }
    },
  );

  context.connection.onRequest(
    "modelscript/diagram.getVisualDiff",
    async (params: {
      uri: string;
      oldText: string;
      newText: string;
      className?: string | undefined;
      diagramType?: string | undefined;
    }) => {
      const escapeHtml = (str: string): string =>
        str
          .replace(/&/g, "&amp;")
          .replace(/</g, "&lt;")
          .replace(/>/g, "&gt;")
          .replace(/"/g, "&quot;")
          .replace(/'/g, "&#39;");

      type DiagramNodeLike = {
        id: string;
        label?: unknown;
        attrs?: { label?: { text?: unknown } };
        data?: { className?: string; type?: string };
        shape?: string;
        x?: number;
        y?: number;
        width?: number;
        height?: number;
      };
      type DiagramEdgeLike = {
        id?: string;
        source?: string | { cell?: string; port?: string };
        target?: string | { cell?: string; port?: string };
      };
      type DiagramDataLike = {
        nodes?: DiagramNodeLike[];
        edges?: DiagramEdgeLike[];
        cells?: unknown[];
      } | null;

      const { cellsToDiagramData } = await import("@modelscript/diagram/svg");
      const normalizeDiagram = (rawData: DiagramDataLike): DiagramDataLike =>
        rawData && !Array.isArray(rawData.nodes) && Array.isArray(rawData.cells)
          ? (cellsToDiagramData({
              cells: rawData.cells as Parameters<typeof CellsToDiagramDataFn>[0]["cells"],
            }) as DiagramDataLike)
          : rawData;

      const extractRealNodes = (data: DiagramDataLike): DiagramNodeLike[] =>
        Array.isArray(data?.nodes)
          ? data.nodes.filter(
              (n) =>
                n &&
                typeof n.id === "string" &&
                !n.id.startsWith("__") &&
                !n.id.startsWith("solder_dot_") &&
                !n.id.startsWith("wire_crossing_"),
            )
          : [];

      const edgeKey = (e: DiagramEdgeLike): string => {
        const src = typeof e.source === "string" ? e.source : `${e.source?.cell ?? ""}:${e.source?.port ?? ""}`;
        const tgt = typeof e.target === "string" ? e.target : `${e.target?.cell ?? ""}:${e.target?.port ?? ""}`;
        return `${src}->${tgt}`;
      };

      const nodeSignature = (n: DiagramNodeLike): string =>
        JSON.stringify({
          label: n.label ?? n.attrs?.label?.text ?? "",
          className: n.data?.className ?? n.data?.type ?? "",
          shape: n.shape ?? "",
          x: n.x,
          y: n.y,
          width: n.width,
          height: n.height,
        });

      const [oldRaw, newRaw] = await Promise.all([
        context.diagramService
          .handleGetDiagramData({
            uri: params.uri,
            className: params.className,
            diagramType: params.diagramType,
            documentText: params.oldText ?? "",
          })
          .catch(() => null),
        context.diagramService
          .handleGetDiagramData({
            uri: params.uri,
            className: params.className,
            diagramType: params.diagramType,
            documentText: params.newText ?? "",
          })
          .catch(() => null),
      ]);

      const oldData = normalizeDiagram(oldRaw as DiagramDataLike);
      const newData = normalizeDiagram(newRaw as DiagramDataLike);

      const oldNodes = new Map<string, DiagramNodeLike>();
      for (const n of extractRealNodes(oldData)) oldNodes.set(n.id, n);
      const newNodes = new Map<string, DiagramNodeLike>();
      for (const n of extractRealNodes(newData)) newNodes.set(n.id, n);

      const addedNodes: { id: string; label: string; className?: string | undefined }[] = [];
      const removedNodes: { id: string; label: string; className?: string | undefined }[] = [];
      const modifiedNodes: { id: string; label: string; className?: string | undefined }[] = [];

      for (const [id, n] of newNodes) {
        const info = {
          id,
          label: String(n.label ?? n.attrs?.label?.text ?? id),
          className: n.data?.className ?? n.data?.type,
        };
        const prev = oldNodes.get(id);
        if (!prev) {
          addedNodes.push(info);
        } else if (nodeSignature(prev) !== nodeSignature(n)) {
          modifiedNodes.push(info);
        }
      }
      for (const [id, n] of oldNodes) {
        if (!newNodes.has(id)) {
          removedNodes.push({
            id,
            label: String(n.label ?? n.attrs?.label?.text ?? id),
            className: n.data?.className ?? n.data?.type,
          });
        }
      }

      const oldEdges = new Map<string, DiagramEdgeLike>();
      for (const e of Array.isArray(oldData?.edges) ? oldData.edges : []) {
        oldEdges.set(edgeKey(e), e);
      }
      const newEdges = new Map<string, DiagramEdgeLike>();
      for (const e of Array.isArray(newData?.edges) ? newData.edges : []) {
        newEdges.set(edgeKey(e), e);
      }

      const addedEdges: { key: string; id?: string | undefined }[] = [];
      const removedEdges: { key: string; id?: string | undefined }[] = [];
      for (const [k, e] of newEdges) {
        if (!oldEdges.has(k)) addedEdges.push({ key: k, id: e?.id });
      }
      for (const [k, e] of oldEdges) {
        if (!newEdges.has(k)) removedEdges.push({ key: k, id: e?.id });
      }

      const renderItems = (items: string[], color: string, prefix: string) =>
        items.length === 0
          ? `<p style="color:#888;margin:4px 0;">None</p>`
          : `<ul style="margin:4px 0;padding-left:18px;">${items
              .map((item) => `<li style="color:${color};font-family:monospace;">${prefix} ${escapeHtml(item)}</li>`)
              .join("")}</ul>`;

      const html = `
        <div style="font-family:var(--vscode-font-family,sans-serif);padding:16px;color:var(--vscode-editor-foreground,#e2e8f0);background:var(--vscode-editor-background,#0f172a);">
          <h2 style="margin-top:0;">Visual Model Diff</h2>
          <p style="font-size:12px;opacity:0.8;">${escapeHtml(params.uri)}</p>
          <div style="display:flex;gap:16px;margin:12px 0;font-size:13px;">
            <span style="color:#4ade80;">+${addedNodes.length} nodes</span>
            <span style="color:#f87171;">-${removedNodes.length} nodes</span>
            <span style="color:#facc15;">~${modifiedNodes.length} modified</span>
            <span style="color:#4ade80;">+${addedEdges.length} edges</span>
            <span style="color:#f87171;">-${removedEdges.length} edges</span>
          </div>
          <h3>Added Nodes</h3>
          ${renderItems(
            addedNodes.map((n) => (n.className ? `${n.label} (${n.className})` : n.label)),
            "#4ade80",
            "+",
          )}
          <h3>Removed Nodes</h3>
          ${renderItems(
            removedNodes.map((n) => (n.className ? `${n.label} (${n.className})` : n.label)),
            "#f87171",
            "-",
          )}
          <h3>Modified Nodes</h3>
          ${renderItems(
            modifiedNodes.map((n) => (n.className ? `${n.label} (${n.className})` : n.label)),
            "#facc15",
            "~",
          )}
          <h3>Added Edges</h3>
          ${renderItems(
            addedEdges.map((e) => e.key),
            "#4ade80",
            "+",
          )}
          <h3>Removed Edges</h3>
          ${renderItems(
            removedEdges.map((e) => e.key),
            "#f87171",
            "-",
          )}
        </div>
      `;

      return {
        uri: params.uri,
        addedNodes,
        removedNodes,
        modifiedNodes,
        addedEdges,
        removedEdges,
        summary: {
          addedNodes: addedNodes.length,
          removedNodes: removedNodes.length,
          modifiedNodes: modifiedNodes.length,
          addedEdges: addedEdges.length,
          removedEdges: removedEdges.length,
        },
        html,
      };
    },
  );
}
