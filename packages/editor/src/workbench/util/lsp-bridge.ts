// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Typed wrappers around every custom `modelscript/*` LSP request that
 * Editor needs. Each function is a thin async call through the protocol
 * connection established by `lsp-worker.ts`.
 */

import type { GdtOverlayPayload, SpoolKinematicsSpec, StepFeatureAnchor } from "@modelscript/cad";
import {
  DiagramMethods,
  type ComponentPropertyData,
  type DiagramApplyEditsResult,
  type DiagramData,
  type DiagramEdge,
  type DiagramEditAction,
  type DiagramGetDataParams,
  type DiagramNode,
  type DiagramPort,
} from "@modelscript/diagram/protocol";
import { scanModelicaStructure } from "@modelscript/modelica/structure-scanner";
import type { EnsembleConfig, EnsembleResult } from "@modelscript/simulate";
import { inflateRaw } from "pako";
import type { DocumentSymbol, TextEdit } from "vscode-languageserver-protocol";
import { ALL_EDITOR_LANGUAGES } from "../constants";
import {
  createHttpLspTransport,
  getActiveLspTransport,
  getCustomLspTransport,
  hasActiveLspTransport,
  setActiveLspTransport,
  type EditorLspTransport,
} from "./lsp-transport";
import { onLspReconnect, startLsp, stopLsp } from "./lsp-worker";

export { createHttpLspTransport, setActiveLspTransport, type EditorLspTransport };
export type { DiagramApplyEditsResult, DiagramData, DiagramEdge, DiagramEditAction, DiagramNode, DiagramPort };

// ────────────────────────────────────────────────────────────────────
// Helpers
// ────────────────────────────────────────────────────────────────────

let preferredInitialLanguageId: string | undefined;

/** Set the preferred initial language ID before the LSP worker is spawned. */
export function setPreferredLspLanguageId(languageId?: string): void {
  if (languageId && languageId.trim()) {
    preferredInitialLanguageId = languageId.trim().toLowerCase();
  }
}

const EXTENSION_TO_LANGUAGE_ID: Map<string, string> = (() => {
  const map = new Map<string, string>();
  for (const lang of ALL_EDITOR_LANGUAGES) {
    for (const rawExt of lang.extensions) {
      const ext = rawExt.toLowerCase();
      if (!map.has(ext)) {
        map.set(ext, lang.id);
      }
    }
  }
  return map;
})();

function inferLanguageIdFromUri(uri?: string): string | undefined {
  if (!uri) return undefined;
  const clean = uri.split(/[?#]/)[0]?.toLowerCase() ?? "";
  const dotIdx = clean.lastIndexOf(".");
  if (dotIdx === -1) return undefined;
  return EXTENSION_TO_LANGUAGE_ID.get(clean.slice(dotIdx));
}

async function lsp(initialLanguageId?: string): Promise<EditorLspTransport> {
  return getActiveLspTransport(initialLanguageId ?? preferredInitialLanguageId);
}

/** Version counter for incremental didChange notifications. */
const versions = new Map<string, number>();
const openedDocuments = new Map<string, { text: string; languageId: string }>();

/** Returns the URIs of all currently open documents in the LSP workspace. */
export function getOpenedDocumentUris(): string[] {
  return Array.from(openedDocuments.keys());
}

/** Returns the last synced text for an open document URI, if tracked. */
export function getOpenedDocumentText(uri: string): string | undefined {
  return openedDocuments.get(uri)?.text;
}

// Replay open documents automatically if the LSP worker crashes and respawns.
onLspReconnect((conn) => {
  for (const [uri, entry] of openedDocuments.entries()) {
    conn.sendNotification("textDocument/didOpen", {
      textDocument: { uri, languageId: entry.languageId, version: nextVersion(uri), text: entry.text },
    });
  }
});

function nextVersion(uri: string): number {
  const v = (versions.get(uri) ?? 0) + 1;
  versions.set(uri, v);
  return v;
}

/**
 * Synchronously extracts the primary simulatable class name from Modelica source code
 * by delegating to `@modelscript/modelica/structure-scanner` (zero regexes in `packages/editor`).
 * Async callers should prefer `getPrimaryClassName(uri, text)` which queries the WASM GLR CST via LSP.
 */
export function extractPrimaryModelicaClassName(code: string): string | null {
  if (!code || typeof code !== "string") return null;
  const scanned = scanModelicaStructure(code);
  const name = scanned.className?.trim();
  if (!name || name === "Model") return null;
  return name;
}

// ────────────────────────────────────────────────────────────────────
// Document synchronisation
// ────────────────────────────────────────────────────────────────────

/** Notify the LSP that a document was opened. */
export async function didOpen(uri: string, text: string, languageId?: string): Promise<void> {
  const inferred = inferLanguageIdFromUri(uri);
  const effectiveLangId =
    !languageId || (languageId === "modelica" && inferred && inferred !== "modelica" && inferred !== "modelscript")
      ? (inferred ?? "modelica")
      : languageId;
  const existing = openedDocuments.get(uri);
  if (existing && existing.text === text && existing.languageId === effectiveLangId) {
    return;
  }
  const languageChanged = Boolean(existing && existing.languageId !== effectiveLangId);
  openedDocuments.set(uri, { text, languageId: effectiveLangId });
  const c = await lsp(effectiveLangId);
  if (languageChanged) {
    c.sendNotification("textDocument/didClose", {
      textDocument: { uri },
    });
  }
  c.sendNotification("textDocument/didOpen", {
    textDocument: { uri, languageId: effectiveLangId, version: nextVersion(uri), text },
  });
}

/** Notify the LSP that the full content of a document changed. */
export async function didChange(uri: string, text: string): Promise<void> {
  const existing = openedDocuments.get(uri);
  const langId = existing?.languageId ?? inferLanguageIdFromUri(uri);
  if (existing) {
    openedDocuments.set(uri, { ...existing, text });
  } else {
    openedDocuments.set(uri, { text, languageId: langId ?? "modelica" });
  }
  const c = await lsp(langId);
  c.sendNotification("textDocument/didChange", {
    textDocument: { uri, version: nextVersion(uri) },
    contentChanges: [{ text }],
  });
}

/** Notify the LSP that a document was saved. */
export async function didSave(uri: string, text?: string): Promise<void> {
  const existing = openedDocuments.get(uri);
  const langId = existing?.languageId ?? inferLanguageIdFromUri(uri);
  if (text !== undefined) {
    if (existing) {
      openedDocuments.set(uri, { ...existing, text });
    } else {
      openedDocuments.set(uri, { text, languageId: langId ?? "modelica" });
    }
  }
  const c = await lsp(langId);
  c.sendNotification("textDocument/didSave", {
    textDocument: { uri },
    ...(text !== undefined ? { text } : {}),
  });
}

/** Notify the LSP that a document was closed. */
export function didClose(uri: string): void {
  openedDocuments.delete(uri);
  lsp().then((c) => {
    c.sendNotification("textDocument/didClose", {
      textDocument: { uri },
    });
  });
  versions.delete(uri);
}

/** Notify the LSP of the currently visible line ranges in the editor. */
export function didChangeVisibleRanges(uri: string, ranges: { startLine: number; endLine: number }[]): void {
  lsp().then((c) => {
    c.sendNotification("modelscript/visibleRanges", { uri, ranges });
  });
}

// ────────────────────────────────────────────────────────────────────
// LSP types used in Editor
// ────────────────────────────────────────────────────────────────────

export type LspTextEdit = TextEdit;

export interface SimulateParams {
  className?: string | undefined;
  startTime?: number | undefined;
  stopTime?: number | undefined;
  interval?: number | undefined;
  equidistant?: boolean | undefined;
  solver?: string | undefined;
  rtol?: number | undefined;
  atol?: number | undefined;
  numberOfIntervals?: number | undefined;
  steadyStateOnly?: boolean | undefined;
  format?: string | undefined;
  parameterOverrides?: Record<string, number> | undefined;
  sweepConfig?: { parameterName: string; start: number; end: number; steps: number } | undefined;
  ensembleConfig?: EnsembleConfig | undefined;
  flattenerBackend?: "hybrid" | "wasm" | "ts" | "diff" | undefined;
  initialSnapshot?: string | Record<string, unknown> | undefined;
  skipValidation?: boolean | undefined;
  pcbAnalysisMode?: "transient" | "ac" | undefined;
  targetNets?: string[] | undefined;
  timeoutMs?: number | undefined;
}

export const DEFAULT_SIMULATE_TIMEOUT_MS = 35_000;

export interface SimulateResult {
  t: number[];
  y: number[][];
  states: string[];
  pcbAvailableNets?:
    Array<{ net: string; role: "signal" | "power"; totalLengthMm: number; nominalZ0Ohm: number }> | undefined;
  parameters?:
    | {
        name: string;
        type: "real" | "integer" | "boolean" | "enumeration";
        defaultValue: number;
        min?: number | undefined;
        max?: number | undefined;
        step: number;
        unit?: string | undefined;
        enumLiterals?: { ordinal: number; label: string }[] | undefined;
      }[]
    | undefined;
  experiment?:
    | {
        startTime?: number | undefined;
        stopTime?: number | undefined;
        interval?: number | undefined;
        tolerance?: number | undefined;
      }
    | undefined;
  error?: string | undefined;
  sweepResults?: { value: number; y: number[][] }[] | undefined;
  ensembleResult?: EnsembleResult | undefined;
  complianceReport?: unknown | undefined;
  simulationReport?: unknown | undefined;
  pscadExports?:
    | {
        projectName?: string | undefined;
        psoutBase64?: string | undefined;
        comtrade?: { cfg: string; dat: string } | undefined;
        pscadOut?: { inf: string; files: { name: string; content: string }[] } | undefined;
        snapshot?: string | undefined;
        graphFrames?:
          | Array<{
              id: string;
              title: string;
              kind: "graphframe" | "overlay" | "poly" | "xy";
              curves: string[];
              min?: number | undefined;
              max?: number | undefined;
            }>
          | undefined;
        nominalFreqHz?: number | undefined;
      }
    | undefined;
}

export interface TreeNodeInfo {
  id: string;
  name: string;
  compositeName?: string | undefined;
  localizedName?: string | undefined;
  classKind?: string | undefined;
  hasChildren: boolean;
  iconSvg?: string | null | undefined;
}

export type ComponentProperties = ComponentPropertyData;
export type PropertyData = ComponentPropertyData["parameters"][0];

// ────────────────────────────────────────────────────────────────────
// Diagram — Unified API
// ────────────────────────────────────────────────────────────────────

/** Apply a batch of diagram edit actions atomically via the unified API */
export async function applyDiagramEdits(
  uri: string,
  actions: DiagramEditAction[],
  seq = 1,
  className?: string,
): Promise<DiagramApplyEditsResult> {
  return (await lsp()).sendRequest(DiagramMethods.applyEdits, {
    uri,
    seq,
    actions,
    ...(className ? { className } : {}),
  });
}

export async function getDiagramData(
  uri: string,
  className?: string,
  diagramType?: string,
  sidecarContent?: string,
  documentText?: string,
  psseOptions?: DiagramGetDataParams["psseOptions"],
): Promise<DiagramData | null> {
  return (await lsp(inferLanguageIdFromUri(uri))).sendRequest(DiagramMethods.getData, {
    uri,
    className,
    diagramType,
    sidecarContent,
    documentText,
    ...(psseOptions ? { psseOptions } : {}),
  });
}

export async function getComponentProperties(
  uri: string,
  className?: string,
  componentName?: string,
): Promise<ComponentPropertyData | null> {
  return (await lsp()).sendRequest(DiagramMethods.getComponentProperties, { uri, className, componentName });
}

export async function drillDownDiagram(
  uri: string,
  componentName: string,
  className?: string,
): Promise<{ targetClassName?: string; breadcrumbs?: string[] } | null> {
  return (await lsp()).sendRequest(DiagramMethods.drillDown, { uri, componentName, className });
}

export async function getDiagramPalette(
  uri: string,
  className?: string,
): Promise<{ categories?: Array<{ id?: string; name?: string; label?: string; items?: unknown[] }> } | null> {
  return (await lsp()).sendRequest(DiagramMethods.getPalette, { uri, className });
}

export async function onSimulationProgress(
  handler: (payload: {
    uri: string;
    timeSec?: number | undefined;
    stepIndex?: number | undefined;
    voltages?: Record<string, number> | undefined;
    phase?: string | undefined;
    message?: string | undefined;
    percent?: number | undefined;
    completedRuns?: number | undefined;
    totalRuns?: number | undefined;
  }) => void,
): Promise<{ dispose: () => void }> {
  const conn = await lsp();
  if (!conn.onNotification) {
    return { dispose: () => {} };
  }
  const sub = conn.onNotification("modelscript/simulationProgress", (params: unknown) => {
    handler(params as Parameters<typeof handler>[0]);
  });
  return typeof sub === "function" ? { dispose: sub } : sub;
}

// ────────────────────────────────────────────────────────────────────
// Simulation
// ────────────────────────────────────────────────────────────────────

export async function simulate(uri: string, params: SimulateParams = {}): Promise<SimulateResult> {
  const { timeoutMs, ...simulateParams } = params;
  const effectiveTimeoutMs = timeoutMs === undefined ? DEFAULT_SIMULATE_TIMEOUT_MS : timeoutMs;
  const opened = openedDocuments.get(uri);
  const isModelica = /\.(mo|mos|msim)$/i.test(uri) || opened?.languageId === "modelica";

  let timedOut = false;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;

  const runSimulation = async (): Promise<SimulateResult> => {
    let effectiveClassName = simulateParams.className;
    if (!effectiveClassName && isModelica) {
      if (hasActiveLspTransport()) {
        try {
          const listed = await listClasses();
          const matchingClass = listed?.classes?.find((cls) => cls.uri === uri);
          if (matchingClass?.name) {
            effectiveClassName = matchingClass.name;
          }
        } catch {
          // Fall back to local class name extraction
        }
      }
      if (!effectiveClassName && opened?.text) {
        effectiveClassName = extractPrimaryModelicaClassName(opened.text) ?? undefined;
      }
    }

    if (timedOut) {
      throw new Error(`Simulation timed out after ${effectiveTimeoutMs}ms`);
    }

    const conn = await lsp();
    const reqParams = { uri, ...simulateParams, className: effectiveClassName };

    let res: SimulateResult = await conn.sendRequest("modelscript/simulate", reqParams);
    for (let attempt = 0; attempt < 4 && !timedOut && res?.error?.includes("No class definition found"); attempt++) {
      if (opened?.text) {
        conn.sendNotification("textDocument/didChange", {
          textDocument: { uri, version: nextVersion(uri) },
          contentChanges: [{ text: opened.text }],
        });
      }
      await new Promise<void>((resolve) => {
        retryTimer = setTimeout(
          () => {
            retryTimer = null;
            resolve();
          },
          250 * (attempt + 1),
        );
      });
      if (timedOut) break;
      res = await conn.sendRequest("modelscript/simulate", reqParams);
    }
    return res;
  };

  if (!Number.isFinite(effectiveTimeoutMs) || effectiveTimeoutMs <= 0) {
    return runSimulation();
  }

  let timeoutHandle: ReturnType<typeof setTimeout> | null = null;
  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timeoutHandle = setTimeout(() => {
      timedOut = true;
      if (retryTimer !== null) {
        clearTimeout(retryTimer);
        retryTimer = null;
      }
      if (inFlightProjectionParityCount === 0) {
        stopLsp();
        if (!getCustomLspTransport() && typeof Worker !== "undefined") {
          void startLsp(opened?.languageId ?? preferredInitialLanguageId)
            .then((newConn) => {
              for (const [docUri, entry] of openedDocuments.entries()) {
                newConn.sendNotification("textDocument/didOpen", {
                  textDocument: {
                    uri: docUri,
                    languageId: entry.languageId,
                    version: nextVersion(docUri),
                    text: entry.text,
                  },
                });
              }
            })
            .catch(() => {
              // Ignore background restart errors; subsequent requests will retry startLsp
            });
        }
      }
      reject(new Error(`Simulation timed out after ${effectiveTimeoutMs}ms`));
    }, effectiveTimeoutMs);
  });

  try {
    return await Promise.race([runSimulation(), timeoutPromise]);
  } finally {
    if (timeoutHandle !== null) {
      clearTimeout(timeoutHandle);
      timeoutHandle = null;
    }
    if (retryTimer !== null) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
  }
}

// ────────────────────────────────────────────────────────────────────
// Calibration
// ────────────────────────────────────────────────────────────────────

export async function calibrate(uri: string, params: Omit<CalibrateParams, "uri">): Promise<CalibrateResult> {
  return (await lsp()).sendRequest("modelscript/calibrate", { uri, ...params });
}

export async function computeWritebackEdit(params: {
  documentUri?: string | undefined;
  target: string;
  newValue: string;
}): Promise<{
  success: boolean;
  workspaceEdit?:
    | {
        changes?: Record<
          string,
          Array<{
            range: { start: { line: number; character: number }; end: { line: number; character: number } };
            newText: string;
          }>
        >;
      }
    | undefined;
  error?: string | undefined;
}> {
  return (await lsp()).sendRequest("modelscript/computeWritebackEdit", params);
}

export async function getModelParameters(
  uri: string,
  className?: string,
): Promise<{
  parameters: string[];
  parameterValues?: Record<string, number> | undefined;
  variables?: string[] | undefined;
  error?: string | undefined;
}> {
  return (await lsp()).sendRequest("modelscript/getParameters", { uri, className });
}

// ────────────────────────────────────────────────────────────────────
// Flatten
// ────────────────────────────────────────────────────────────────────

export async function flatten(
  name: string,
  uri?: string,
): Promise<{ text: string | null; error?: string | undefined }> {
  return (await lsp()).sendRequest("modelscript/flatten", { name, uri });
}

// ────────────────────────────────────────────────────────────────────
// Library tree
// ────────────────────────────────────────────────────────────────────

const pendingLibraryTreeRequests = new Map<string, Promise<TreeNodeInfo[]>>();

export async function getLibraryTree(uri: string, parentId?: string): Promise<TreeNodeInfo[]> {
  const key = `${uri}::${parentId ?? "__root__"}`;
  const existing = pendingLibraryTreeRequests.get(key);
  if (existing) return existing;
  const req = (async () => {
    const res = await (
      await lsp()
    ).sendRequest<TreeNodeInfo[] | null>("modelscript/getLibraryTree", {
      uri,
      parentId,
    });
    return Array.isArray(res) ? res : [];
  })().finally(() => {
    if (pendingLibraryTreeRequests.get(key) === req) {
      pendingLibraryTreeRequests.delete(key);
    }
  });
  pendingLibraryTreeRequests.set(key, req);
  return req;
}

export async function getClassSource(
  className: string,
): Promise<{ content: string | null; error?: string | undefined }> {
  return (await lsp()).sendRequest("modelscript/getClassSource", { className });
}

export const globalClassIconCache = new Map<string, string | null>();
const pendingIconRequests = new Map<string, Promise<string | null>>();

export async function getClassIcon(className: string, uri?: string): Promise<string | null> {
  if (!className) return null;
  const clean = className.startsWith("__LIB__:") ? className.slice("__LIB__:".length) : className;

  if (globalClassIconCache.has(clean)) {
    const val = globalClassIconCache.get(clean) ?? null;
    if (className !== clean && !globalClassIconCache.has(className)) {
      globalClassIconCache.set(className, val);
    }
    return val;
  }
  if (pendingIconRequests.has(clean)) {
    return pendingIconRequests.get(clean)!;
  }

  const req = (async () => {
    try {
      const conn = await lsp();
      const res = await conn.sendRequest<string | null>("modelscript/getClassIcon", { className: clean, uri });
      globalClassIconCache.set(clean, res ?? null);
      if (className !== clean) globalClassIconCache.set(className, res ?? null);
      return res ?? null;
    } catch {
      globalClassIconCache.set(clean, null);
      if (className !== clean) globalClassIconCache.set(className, null);
      return null;
    } finally {
      pendingIconRequests.delete(clean);
    }
  })();

  pendingIconRequests.set(clean, req);
  return req;
}

export async function getClassIcons(classNames: string[], uri?: string): Promise<Record<string, string>> {
  const missing: string[] = [];
  const out: Record<string, string> = {};
  for (const raw of classNames) {
    const clean = raw.startsWith("__LIB__:") ? raw.slice("__LIB__:".length) : raw;
    const cached = globalClassIconCache.get(clean);
    if (cached !== undefined) {
      if (cached) out[raw] = cached;
    } else if (clean) {
      missing.push(clean);
    }
  }
  if (missing.length === 0) return out;

  try {
    const batch = await (
      await lsp()
    ).sendRequest<Record<string, string | null>>("modelscript/getClassIcons", {
      classNames: missing,
      ...(uri ? { uri } : {}),
    });
    if (batch && typeof batch === "object") {
      for (const [cls, svg] of Object.entries(batch)) {
        globalClassIconCache.set(cls, svg ?? null);
        if (typeof svg === "string" && svg.includes("<svg")) {
          out[cls] = svg;
        }
      }
    }
  } catch {
    // Fall back silently if worker is still starting
  }
  return out;
}

export interface CatalogComponentInfo {
  fqn: string;
  name: string;
  kind: string;
  packageName: string;
  subpackage: string;
  description?: string | undefined;
  language?: string | undefined;
  hasLiveIcon: boolean;
}

export async function getComponentCatalog(): Promise<CatalogComponentInfo[]> {
  try {
    const res = await (
      await lsp()
    ).sendRequest<{ components?: CatalogComponentInfo[] }>("modelscript/getComponentCatalog", {});
    return Array.isArray(res?.components) ? res.components : [];
  } catch {
    return [];
  }
}

export async function searchClasses(query: string, limit = 50): Promise<{ results: TreeNodeInfo[] }> {
  return (await lsp()).sendRequest("modelscript/searchClasses", { query, limit });
}

// ────────────────────────────────────────────────────────────────────
// CAD
// ────────────────────────────────────────────────────────────────────

export async function getCadComponents(
  uri: string,
  className?: string,
  documentText?: string,
  options?: { rollbackIndex?: number | undefined; engine?: "manifold" | "occt" | "auto" | undefined },
): Promise<
  {
    name: string;
    cad:
      | string
      | {
          uri: string;
          position?: [number, number, number];
          rotation?: [number, number, number];
          scale?: [number, number, number];
        };
    dynamicBindings: {
      property: string;
      index: number;
      variable: string;
      unit?: string;
      scaleFactor?: number;
      scale?: number;
    }[];
    shapeType?: string | undefined;
    defaults?: Record<string, unknown> | undefined;
    proceduralMesh?:
      | {
          vertices: number[];
          normals: number[];
          indices: number[];
          color?: [number, number, number, number] | undefined;
        }
      | undefined;
    ports?: unknown[] | undefined;
    sourceMetadata?: Record<string, unknown> | undefined;
  }[]
> {
  return (await lsp(inferLanguageIdFromUri(uri))).sendRequest("modelscript/getCadComponents", {
    uri,
    className,
    documentText,
    ...(options?.rollbackIndex !== undefined ? { rollbackIndex: options.rollbackIndex } : {}),
    ...(options?.engine !== undefined ? { engine: options.engine } : {}),
  });
}

export async function getCadParameters(
  uri: string,
  documentText?: string,
): Promise<
  Array<{
    readonly name: string;
    readonly value: number | boolean | string;
    readonly valueKind: "number" | "boolean" | "string";
    readonly line?: number | undefined;
    readonly min?: number | undefined;
    readonly max?: number | undefined;
    readonly step?: number | undefined;
    readonly configOptions?: readonly string[] | undefined;
  }>
> {
  return (await lsp(inferLanguageIdFromUri(uri))).sendRequest("modelscript/getCadParameters", {
    uri,
    documentText,
  });
}

export async function getCadFeatureTree(
  uri: string,
  documentText?: string,
): Promise<
  Array<{
    readonly id: string;
    readonly kind: "boolean" | "transform" | "primitive" | "loop" | "module";
    readonly op: string;
    readonly label: string;
    readonly line: number;
    readonly startOffset: number;
    readonly opOffset: number;
    readonly modifier: "*" | "!" | "#" | "%" | null;
    readonly children: Array<unknown>;
  }>
> {
  return (await lsp(inferLanguageIdFromUri(uri))).sendRequest("modelscript/getCadFeatureTree", {
    uri,
    documentText,
  });
}

export interface DocumentScalarParameter {
  readonly name: string;
  readonly value: string;
  readonly unit?: string | undefined;
  readonly line: number;
  readonly startOffset: number;
  readonly endOffset: number;
  readonly valueStartOffset: number;
  readonly valueEndOffset: number;
}

export async function getDocumentParameters(uri: string, documentText?: string): Promise<DocumentScalarParameter[]> {
  return (await lsp(inferLanguageIdFromUri(uri))).sendRequest("modelscript/getDocumentParameters", {
    uri,
    documentText,
  });
}

export async function getPrimaryClassName(uri: string, documentText?: string): Promise<string | null> {
  const res = await (
    await lsp(inferLanguageIdFromUri(uri))
  ).sendRequest<{ className?: string | null }>("modelscript/getPrimaryClassName", { uri, documentText });
  return res?.className ?? null;
}

export interface ApplyCadEditParams {
  uri: string;
  documentText?: string | undefined;
  languageId?: string | undefined;
  kind:
    | "gizmo"
    | "dimension"
    | "face_tag"
    | "assembly_joint"
    | "push_pull"
    | "fillet_edge"
    | "chamfer_edge"
    | "shell_face"
    | "delete_face"
    | "commit_sketch"
    | "linear_pattern"
    | "circular_pattern"
    | "toggle_suppress_feature"
    | "promote_step_to_msx"
    | "hole"
    | "mirror"
    | "draft"
    | "mate"
    | "base_flange"
    | "edge_flange"
    | "edit_feature"
    | "update_parameter";
  payload: object;
}

export interface ApplyCadEditResult {
  applied: boolean;
  updatedSource?: string | undefined;
  replacedRange?: { startOffset: number; endOffset: number } | undefined;
  newText?: string | undefined;
  suggestedFilename?: string | undefined;
  locked?: boolean | undefined;
  lockReason?: string | undefined;
  error?: string | undefined;
}

export async function applyCadEditInEditor(params: ApplyCadEditParams): Promise<ApplyCadEditResult> {
  return (await lsp(params.languageId ?? inferLanguageIdFromUri(params.uri))).sendRequest(
    "modelscript/applyCadEdit",
    params,
  );
}

export interface DiagramPreviewRequestItem {
  id: string;
  className?: string | undefined;
  uri?: string | undefined;
  documentText?: string | undefined;
  languageId?: string | undefined;
  diagramType?: string | undefined;
  prefer3d?: boolean | undefined;
}

export interface DiagramPreviewResultItem {
  svg: string;
  nodeCount: number;
  edgeCount: number;
  is3d?: boolean | undefined;
}

export async function getDiagramPreviewSvgs(
  items: DiagramPreviewRequestItem[],
  isDark = false,
): Promise<Record<string, DiagramPreviewResultItem>> {
  if (!items.length) return {};
  try {
    const res = await (
      await lsp()
    ).sendRequest<{
      previews?: Record<string, DiagramPreviewResultItem>;
    }>("modelscript/getDiagramPreviewSvgs", { items, isDark });
    return res?.previews ?? {};
  } catch {
    return {};
  }
}

// ────────────────────────────────────────────────────────────────────
// List classes (for model tabs)
// ────────────────────────────────────────────────────────────────────

export async function listClasses(): Promise<{
  classes: { name: string; kind: string; uri: string }[];
}> {
  return (await lsp()).sendRequest("modelscript/listClasses", {});
}

export async function parseCode(code: string): Promise<{
  classes: { name: string; kind: string }[];
  syntaxErrors: string[];
}> {
  return (await lsp()).sendRequest("modelscript/parse", { code });
}

export type LspDocumentSymbol = DocumentSymbol;

export async function verifyAllInLsp<T = Record<string, unknown>>(
  params: {
    uri?: string;
    target?: string;
    all?: boolean;
    options?: Record<string, unknown>;
  } = {},
): Promise<T> {
  return (await lsp()).sendRequest("modelscript/verifyAll", params);
}

export async function listProjectionProvidersInLsp(): Promise<{
  languages: Array<{ languageId: string; targetName: string; supportsParity: boolean }>;
}> {
  return (await lsp()).sendRequest("modelscript/listProjectionProviders", {});
}

export interface EditorSignalParityMetric {
  label: string;
  nativeSignal: string;
  modelicaSignal: string;
  unit?: string | undefined;
  traceKey?: string | undefined;
  rmse: number;
  nrmse: number;
  maxAbsError: number;
  passed: boolean;
}

export interface EditorParityOverlaySeries {
  label: string;
  nativeSignal: string;
  modelicaSignal: string;
  unit?: string | undefined;
  traceKey?: string | undefined;
  native: number[];
  projected: number[];
  residual: number[];
}

export interface EditorProjectionParityResponse {
  passed: boolean;
  languageId: string;
  targetName: string;
  scope: "full" | "plant";
  summary: {
    overallRmse: number;
    maxNrmse?: number | undefined;
    maxAbsError: number;
    nativeMs: number;
    projectedMs: number;
    matchedSignals: number;
    tolerance: number;
  };
  perSignalMetrics: EditorSignalParityMetric[];
  overlay: {
    t: number[];
    series: EditorParityOverlaySeries[];
  };
  generatedModel: {
    filename: string;
    uri: string;
    modelName: string;
    source: string;
    targetName: string;
    traceMap?: Record<string, { startLine: number; endLine: number }> | undefined;
  };
  projectedError?: string | undefined;
  nativeError?: string | undefined;
}

export interface EditorProjectionParityProgress {
  stage: string;
  stageIndex: number;
  totalStages: number;
  label: string;
  detail?: string | undefined;
  percent: number;
  elapsedMs: number;
}

let inFlightProjectionParityCount = 0;

export async function verifyProjectionParityInLsp<T = EditorProjectionParityResponse>(params: {
  uri: string;
  targetName?: string | undefined;
  scope?: "full" | "plant" | undefined;
  focusBus?: number | undefined;
  stopTime?: number | undefined;
  interval?: number | undefined;
  tolerance?: number | undefined;
  customModelicaSource?: string | undefined;
  customModelName?: string | undefined;
  disturbance?:
    | {
        faultBus?: number | undefined;
        faultStartSec?: number | undefined;
        faultClearSec?: number | undefined;
        faultSusceptancePu?: number | undefined;
      }
    | undefined;
  onProgress?: ((progress: EditorProjectionParityProgress) => void) | undefined;
}): Promise<T> {
  const { onProgress, ...rpcParams } = params;
  const conn = await lsp();
  let sub: { dispose(): void } | (() => void) | null = null;
  if (onProgress && conn.onNotification) {
    sub = conn.onNotification("modelscript/projectionParityProgress", (rawEv: unknown) => {
      const ev = rawEv as Partial<EditorProjectionParityProgress> | null | undefined;
      if (ev && typeof ev.percent === "number") {
        onProgress(ev as EditorProjectionParityProgress);
      }
    });
  }
  inFlightProjectionParityCount += 1;
  try {
    return await conn.sendRequest("modelscript/verifyProjectionParity", rpcParams);
  } finally {
    inFlightProjectionParityCount = Math.max(0, inFlightProjectionParityCount - 1);
    if (typeof sub === "function") {
      sub();
    } else {
      sub?.dispose();
    }
  }
}

export interface EditorB2BVerificationResponse {
  success: boolean;
  stage?:
    | {
        stage?: string | undefined;
        name?: string | undefined;
        passed: boolean;
        certified?: boolean | undefined;
        durationMs?: number | undefined;
        summary?: string | undefined;
        violations?:
          | Array<{
              id?: string | undefined;
              severity?: string | undefined;
              message: string;
            }>
          | undefined;
      }
    | undefined;
  modelName?: string | undefined;
  tolerance?: number | undefined;
  maxDiscrepancy?: number | undefined;
  worstVariable?: string | undefined;
  sha256CSource?: string | undefined;
  milTimeSpan?: [number, number] | undefined;
  formattedOutput?: string | undefined;
  error?: string | undefined;
  // Legacy optional aliases supported across older webview payloads
  complianceLevel?: string | undefined;
  maxDifference?: number | undefined;
  worstDivergingVariable?: string | undefined;
}

export async function verifyB2BInLsp(
  uri: string,
  options?: {
    target?: string | undefined;
    tolerance?: number | undefined;
    compiler?: string | undefined;
    fixedStepDt?: number | undefined;
    format?: "terminal" | "json" | "ctrf" | "junit" | "sarif" | "html" | "dhf" | undefined;
  },
): Promise<EditorB2BVerificationResponse> {
  const c = await lsp(inferLanguageIdFromUri(uri));
  return c.sendRequest<EditorB2BVerificationResponse>("modelscript/verifyB2B", {
    uri,
    ...(options?.target !== undefined ? { target: options.target } : {}),
    ...(options?.tolerance !== undefined ? { tolerance: options.tolerance } : {}),
    ...(options?.compiler !== undefined ? { compiler: options.compiler } : {}),
    ...(options?.fixedStepDt !== undefined ? { fixedStepDt: options.fixedStepDt } : {}),
    ...(options?.format !== undefined ? { format: options.format } : {}),
  });
}

export async function executeLspAction<T = Record<string, unknown>>(
  actionId: string,
  languageId: string,
  uri: string,
  inputs: Record<string, unknown> = {},
): Promise<T> {
  return (await lsp()).sendRequest("modelscript/executeAction", {
    actionId,
    languageId,
    uri,
    inputs,
  });
}

export async function getDocumentSymbols(uri: string): Promise<LspDocumentSymbol[]> {
  return (await lsp()).sendRequest("textDocument/documentSymbol", { textDocument: { uri } });
}

export async function getWorkspaceSymbols(query: string): Promise<unknown[]> {
  const res = await (await lsp()).sendRequest<unknown[] | null>("workspace/symbol", { query });
  return Array.isArray(res) ? res : [];
}

export async function updateLspSettings(settings: Record<string, unknown>): Promise<void> {
  const c = await lsp();
  c.sendNotification("workspace/didChangeConfiguration", { settings });
  c.sendNotification("modelscript/updateSettings", settings);
}

export interface MountedLibraryEntry {
  name: string;
  version: string;
  description?: string | undefined;
  language?: string | undefined;
  explicitlyInstalled?: boolean | undefined;
  category?: "library" | "standard-pack" | undefined;
  standardCode?: string | undefined;
  standardEdition?: string | undefined;
  profile?: string | undefined;
  activation?: "import" | "explicit" | "workspace" | undefined;
  active?: boolean | undefined;
}

let pendingMountedLibrariesRequest: Promise<{
  mounted: MountedLibraryEntry[];
  loading: Array<{ name: string; version: string; status?: string; message?: string }>;
}> | null = null;

export async function getMountedLibraries(): Promise<{
  mounted: MountedLibraryEntry[];
  loading: Array<{ name: string; version: string; status?: string; message?: string }>;
}> {
  if (!hasActiveLspTransport()) {
    return { mounted: [], loading: [] };
  }
  if (pendingMountedLibrariesRequest) return pendingMountedLibrariesRequest;
  pendingMountedLibrariesRequest = (async () => {
    try {
      const res = await (
        await lsp()
      ).sendRequest<{
        mounted?: MountedLibraryEntry[];
        loading?: Array<{ name: string; version: string; status?: string; message?: string }>;
      } | null>("modelscript/getMountedLibraries", {});
      return {
        mounted: Array.isArray(res?.mounted) ? res.mounted : [],
        loading: Array.isArray(res?.loading) ? res.loading : [],
      };
    } catch {
      return { mounted: [], loading: [] };
    } finally {
      pendingMountedLibrariesRequest = null;
    }
  })();
  return pendingMountedLibrariesRequest;
}

export async function getActiveStandards(): Promise<MountedLibraryEntry[]> {
  try {
    const res = await (
      await lsp()
    ).sendRequest<{ standards?: MountedLibraryEntry[] }>("modelscript/getActiveStandards", {});
    return res?.standards ?? [];
  } catch {
    return [];
  }
}

export async function setActiveStandard(packageName: string, active: boolean): Promise<MountedLibraryEntry[]> {
  const res = await (
    await lsp()
  ).sendRequest<{ ok?: boolean; standards?: MountedLibraryEntry[] }>("modelscript/setActiveStandards", {
    packageName,
    active,
  });
  return res?.standards ?? [];
}

export async function installDependency(name: string, version: string): Promise<MountedLibraryEntry[]> {
  const conn = await lsp();
  try {
    const res = await conn.sendRequest<{
      ok: boolean;
      name: string;
      version: string;
      mounted: MountedLibraryEntry[];
      error?: string;
    }>("modelscript/installPackage", { name, version });
    if (res && res.ok === false) {
      throw new Error(res.error || `Failed to mount ${name}@${version}`);
    }
    return res?.mounted ?? [];
  } catch (err) {
    // Only fall back to notification if request method itself was unrecognized
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.includes("Method not found") || msg.includes("-32601")) {
      conn.sendNotification("modelscript/installDependency", { name, version });
      return [];
    }
    throw err;
  }
}

export async function uninstallDependency(name: string): Promise<MountedLibraryEntry[]> {
  const conn = await lsp();
  try {
    const res = await conn.sendRequest<{
      ok: boolean;
      evicted: number;
      mounted: MountedLibraryEntry[];
      error?: string;
    }>("modelscript/uninstallPackage", { name });
    if (res && res.ok === false) {
      throw new Error(res.error || `Failed to remove ${name}`);
    }
    return res?.mounted ?? [];
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.includes("Method not found") || msg.includes("-32601")) {
      conn.sendNotification("modelscript/uninstallDependency", { name });
      return [];
    }
    throw err;
  }
}

/** Unloads all currently mounted libraries if the LSP worker is already running. */
export async function unloadAllMountedLibraries(): Promise<void> {
  if (!hasActiveLspTransport()) return;
  try {
    const { mounted } = await getMountedLibraries();
    if (!mounted || mounted.length === 0) return;
    await Promise.all(mounted.map((lib) => uninstallDependency(lib.name).catch(() => undefined)));
  } catch {
    // ignore errors during workspace reset
  }
}

/** Place a component onto the diagram canvas at (x, y) via unified diagram edits. */
export async function placeComponent(uri: string, className: string, x = 0, y = 0): Promise<DiagramApplyEditsResult> {
  return applyDiagramEdits(uri, [{ type: "addComponent", className, x, y } as DiagramEditAction], 1);
}

/** Extract text entries from a standard ZIP archive buffer using pako.inflateRaw. */
function extractZipTextFiles(zipBytes: Uint8Array): Record<string, string> {
  const files: Record<string, string> = {};
  const view = new DataView(zipBytes.buffer, zipBytes.byteOffset, zipBytes.byteLength);
  const decoder = new TextDecoder("utf-8");

  // Try Central Directory at end of archive first for reliable sizes (handles data descriptors)
  let eocdOffset = -1;
  for (let i = zipBytes.byteLength - 22; i >= Math.max(0, zipBytes.byteLength - 65557); i--) {
    if (view.getUint32(i, true) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }

  if (eocdOffset !== -1) {
    const cdEntries = view.getUint16(eocdOffset + 10, true);
    let cdOffset = view.getUint32(eocdOffset + 16, true);
    for (let e = 0; e < cdEntries && cdOffset + 46 <= zipBytes.byteLength; e++) {
      if (view.getUint32(cdOffset, true) !== 0x02014b50) break;
      const method = view.getUint16(cdOffset + 10, true);
      const compSize = view.getUint32(cdOffset + 20, true);
      const nameLen = view.getUint16(cdOffset + 28, true);
      const extraLen = view.getUint16(cdOffset + 30, true);
      const commentLen = view.getUint16(cdOffset + 32, true);
      const localHeaderOffset = view.getUint32(cdOffset + 42, true);
      const name = decoder.decode(zipBytes.subarray(cdOffset + 46, cdOffset + 46 + nameLen));
      cdOffset += 46 + nameLen + extraLen + commentLen;

      if (name.endsWith("/") || localHeaderOffset + 30 > zipBytes.byteLength) continue;
      const dotIdx = name.lastIndexOf(".");
      if (dotIdx === -1 || !EXTENSION_TO_LANGUAGE_ID.has(name.slice(dotIdx).toLowerCase())) {
        continue;
      }

      const localNameLen = view.getUint16(localHeaderOffset + 26, true);
      const localExtraLen = view.getUint16(localHeaderOffset + 28, true);
      const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
      if (dataStart + compSize > zipBytes.byteLength) continue;
      const rawSlice = zipBytes.subarray(dataStart, dataStart + compSize);

      try {
        if (method === 0) {
          files[name] = decoder.decode(rawSlice);
        } else if (method === 8) {
          const inflated = inflateRaw(rawSlice);
          files[name] = decoder.decode(inflated);
        }
      } catch {
        // skip corrupt entry
      }
    }
    return files;
  }

  // Fallback: sequential scan of Local File Headers (PK\x03\x04)
  let offset = 0;
  while (offset + 30 <= zipBytes.byteLength) {
    const sig = view.getUint32(offset, true);
    if (sig !== 0x04034b50) break;
    const method = view.getUint16(offset + 8, true);
    const compSize = view.getUint32(offset + 18, true);
    const nameLen = view.getUint16(offset + 26, true);
    const extraLen = view.getUint16(offset + 28, true);
    const name = decoder.decode(zipBytes.subarray(offset + 30, offset + 30 + nameLen));
    const dataStart = offset + 30 + nameLen + extraLen;
    if (dataStart + compSize > zipBytes.byteLength) break;

    if (!name.endsWith("/") && compSize > 0) {
      const rawSlice = zipBytes.subarray(dataStart, dataStart + compSize);
      try {
        if (method === 0) {
          files[name] = decoder.decode(rawSlice);
        } else if (method === 8) {
          files[name] = decoder.decode(inflateRaw(rawSlice));
        }
      } catch {
        // skip
      }
    }
    offset = dataStart + compSize;
  }

  return files;
}

/**
 * Register an FMU archive (base64-encoded) in the active LSP workspace.
 */
export async function registerFmu(name: string, data: string): Promise<{ ok: boolean; error?: string }> {
  const conn = await lsp();
  try {
    return await conn.sendRequest<{ ok: boolean; error?: string }>("modelscript/registerFmu", { name, data });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { ok: false, error: msg };
  }
}

export interface ImportFmuResult {
  ok: boolean;
  source?: string | undefined;
  uri?: string | undefined;
  modelName?: string | undefined;
  className?: string | undefined;
  classKind?: "model" | "block" | undefined;
  backend?: string | undefined;
  inputCount?: number | undefined;
  outputCount?: number | undefined;
  error?: string | undefined;
}

/**
 * Import an `.fmu` archive (base64-encoded), store its binary archive in the LSP
 * simulation registry, and generate/inject its Modelica wrapper class.
 */
export async function importFmuArchive(
  name: string,
  data: string,
  opts?: { targetUri?: string | undefined; packageName?: string | undefined },
): Promise<ImportFmuResult> {
  const conn = await lsp();
  try {
    return await conn.sendRequest<ImportFmuResult>("modelscript/importFmu", {
      name,
      data,
      ...(opts?.targetUri ? { targetUri: opts.targetUri } : {}),
      ...(opts?.packageName ? { packageName: opts.packageName } : {}),
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { ok: false, error: msg };
  }
}

export interface LoadLibraryResult {
  packageName: string;
  fileCount: number;
}

/**
 * Load a library archive (.zip), FMU (.fmu), or Modelica/SysML source file from a Uint8Array
 * buffer into the active LSP workspace.
 *
 * Accepts either `(buffer, filename)` or `(filename, buffer)`.
 */
export async function loadLibraryFromBuffer(
  arg1: Uint8Array | ArrayBuffer | string,
  arg2: string | Uint8Array | ArrayBuffer,
): Promise<LoadLibraryResult> {
  let buffer: Uint8Array;
  let filename: string;

  if (typeof arg1 === "string") {
    filename = arg1;
    buffer = arg2 instanceof Uint8Array ? arg2 : new Uint8Array(arg2 as ArrayBuffer);
  } else {
    buffer = arg1 instanceof Uint8Array ? arg1 : new Uint8Array(arg1 as ArrayBuffer);
    filename = typeof arg2 === "string" ? arg2 : "UploadedLibrary";
  }

  const conn = await lsp();
  const cleanName = filename.replace(/\.(zip|mo|fmu|msx|sysml|sysml2)$/i, "") || "UploadedLibrary";

  if (/\.fmu$/i.test(filename)) {
    const chunkSize = 0x8000;
    const chunks: string[] = [];
    for (let i = 0; i < buffer.length; i += chunkSize) {
      chunks.push(String.fromCharCode.apply(null, Array.from(buffer.subarray(i, i + chunkSize))));
    }
    const base64 = btoa(chunks.join(""));
    await conn.sendRequest("modelscript/importFmu", { name: cleanName, data: base64 });
    return { packageName: cleanName, fileCount: 1 };
  }

  const isZip =
    /\.zip$/i.test(filename) ||
    (buffer.length >= 4 && buffer[0] === 0x50 && buffer[1] === 0x4b && buffer[2] === 0x03 && buffer[3] === 0x04);

  if (isZip) {
    const extracted = extractZipTextFiles(buffer);
    const keys = Object.keys(extracted);
    if (keys.length === 0) {
      throw new Error(`No supported model files found inside archive '${filename}'.`);
    }
    // Infer top-level package name from root directory if present
    const firstSegment = keys[0]?.split("/")[0]?.split(" ")[0];
    const pkgName = firstSegment && keys[0]?.includes("/") ? firstSegment : cleanName;
    conn.sendNotification("modelscript/registryPackages", {
      packages: [
        {
          name: pkgName,
          version: "1.0.0",
          files: extracted,
        },
      ],
    });
    return { packageName: pkgName, fileCount: keys.length };
  }

  // Single source file (.mo, .sysml, etc.)
  const text = new TextDecoder("utf-8").decode(buffer);
  conn.sendNotification("modelscript/registryPackages", {
    packages: [
      {
        name: cleanName,
        version: "1.0.0",
        files: { [`${cleanName}/${filename}`]: text },
      },
    ],
  });
  return { packageName: cleanName, fileCount: 1 };
}

// ────────────────────────────────────────────────────────────────────
// Utilities
// ────────────────────────────────────────────────────────────────────

/**
 * Convert an array of LSP TextEdits to Monaco IIdentifiedSingleEditOperation[]
 * and apply them to the given editor.
 */
export function applyLspEdits(
  monacoEditor: import("monaco-editor").editor.ICodeEditor,
  edits: LspTextEdit[],
  source = "lsp-bridge",
): void {
  if (!edits || edits.length === 0) return;

  const monacoEdits = edits.map((e) => ({
    range: {
      startLineNumber: e.range.start.line + 1,
      startColumn: e.range.start.character + 1,
      endLineNumber: e.range.end.line + 1,
      endColumn: e.range.end.character + 1,
    },
    text: e.newText,
  }));

  monacoEditor.pushUndoStop();
  monacoEditor.executeEdits(source, monacoEdits);
  monacoEditor.pushUndoStop();
}

export { applyLspTextEditsToString } from "./text-edits";

export interface CalibrateParams {
  uri: string;
  className?: string | undefined; // Target model to calibrate
  csvData?: string | undefined; // Raw CSV text
  comtradeData?: string | undefined; // Raw IEEE COMTRADE (.cff) text
  comtradeMode?: "raw" | "phasor" | undefined; // Raw samples or fundamental RMS phasor extraction
  timeColumn?: string | undefined;
  columnMapping?: Record<string, string> | undefined; // e.g., { "csvVar": "modelVar" }
  parameters: string[]; // List of parameters to optimize
  parameterBounds?: Record<string, { min: number; max: number }> | undefined;
  tolerance?: number | undefined;
  maxIterations?: number | undefined;
  method?: "lm" | "sqp" | undefined;
}

export interface CalibrateResult {
  success: boolean;
  parameters: Record<string, number>; // The optimal values found
  residual: number;
  iterations: number;
  simulated: {
    t: number[];
    y: number[][];
    states: string[];
  };
  measured?: Record<string, { t: number[]; y: number[] }> | undefined;
  costHistory: number[];
  error?: string | undefined;
}

export interface FlatSemanticEdit {
  action: "none" | "insert" | "delete" | "update" | "move";
  description: string;
  kind?: string | undefined;
  oldRange?:
    | {
        startLine: number;
        startCharacter: number;
        endLine: number;
        endCharacter: number;
      }
    | undefined;
  newRange?:
    | {
        startLine: number;
        startCharacter: number;
        endLine: number;
        endCharacter: number;
      }
    | undefined;
  regulatoryImpact?:
    | {
        isSafetyCritical: boolean;
        hazardId?: string | undefined;
        hazardName?: string | undefined;
        requirementId?: string | undefined;
        riskSeverity?: number | undefined;
        invalidatedLinks?:
          | {
              targetName: string;
              targetKind: string;
              reason: string;
            }[]
          | undefined;
      }
    | undefined;
}

/**
 * Computes an AST-level semantic diff using the native WebAssembly GLR parser and Salsa query engine
 * via the background LSP worker, returning precise character ranges and ISO 14971 regulatory impact.
 */
export async function getSemanticDiff(
  uri: string,
  oldText: string,
  newText: string,
): Promise<{ diffs: FlatSemanticEdit[] }> {
  const c = await lsp(inferLanguageIdFromUri(uri));
  return c.sendRequest<{ diffs: FlatSemanticEdit[] }>("modelscript/getSemanticDiff", {
    uri,
    oldText,
    newText,
  });
}

export interface CompileStepFromSourcesEditorParams {
  scadText: string;
  qifText?: string | undefined;
  scadUri?: string | undefined;
  qifUri?: string | undefined;
  stepUri?: string | undefined;
  modelicaUri?: string | undefined;
  assemblyName?: string | undefined;
  timeStamp?: string | undefined;
}

export interface CompileStepFromSourcesEditorResult {
  stepText: string;
  featureAnchors: readonly StepFeatureAnchor[];
  spools: readonly SpoolKinematicsSpec[];
  gdtOverlay: GdtOverlayPayload;
  partNames: readonly string[];
  error?: string | undefined;
}

export interface StepMeshEditorResult {
  id: number;
  name: string;
  type?: string | undefined;
  color?: readonly number[] | undefined;
  vertices: number[] | Float32Array;
  normals: number[] | Float32Array;
  indices: number[] | Uint32Array;
}

/**
 * Compile `.scad` (+ optional `.qif`) into an ISO-10303-21 AP242 STEP artifact
 * with embedded provenance (`/* @modelscript-meta {...} *\/`) and GD&T overlay.
 */
export async function compileStepFromSourcesInEditor(
  params: CompileStepFromSourcesEditorParams,
): Promise<CompileStepFromSourcesEditorResult> {
  const c = await lsp("scad");
  return c.sendRequest<CompileStepFromSourcesEditorResult>("modelscript/compileStepFromSources", params);
}

/**
 * Tessellate an ISO-10303-21 STEP document into labeled triangular meshes via the LSP STEP kernel.
 */
export async function getStepMeshesInEditor(uri: string, documentText?: string): Promise<StepMeshEditorResult[]> {
  const c = await lsp("step");
  const res = await c.sendRequest<StepMeshEditorResult[]>("modelscript/getStepMeshes", {
    uri,
    ...(documentText !== undefined ? { documentText } : {}),
  });
  return Array.isArray(res) ? res : [];
}

// ────────────────────────────────────────────────────────────────────
// Digital Thread & Cross-Artifact Verification
// ────────────────────────────────────────────────────────────────────

export interface EditorThreadGraphNode {
  domain: string;
  domainIndex: number;
  nodeId: number;
  name: string;
  status: "synced" | "stale" | "conflict" | "unverified" | "removed";
  uri?: string | undefined;
  line?: number | undefined;
  column?: number | undefined;
  properties?: Record<string, unknown> | undefined;
}

export interface EditorThreadGraphItem {
  threadId: number | string;
  revision: number;
  status: "synced" | "stale" | "conflict" | "removed";
  nodes: EditorThreadGraphNode[];
  diagnostics?: Array<{
    domain: string;
    elementName: string;
    severity: "error" | "warning" | "info";
    message: string;
    line: number;
    column: number;
    code?: string | undefined;
    sourceDomain?: string | undefined;
    sourceValue?: number | undefined;
    targetDomain?: string | undefined;
    targetValue?: number | undefined;
    simplexConsensus?: number | undefined;
    unit?: string | undefined;
  }>;
}

export interface EditorThreadGraphResponse {
  threads: EditorThreadGraphItem[];
  domains: string[];
  summary: {
    totalThreads: number;
    synced: number;
    stale: number;
    conflict: number;
    unverified: number;
  };
}

export interface EditorBlastRadiusResult {
  impactedThreads: Array<number | string>;
  impactedNodes: Array<{ domain: string; nodeId: number }>;
  totalImpactedCount: number;
}

export interface EditorReconcileResult {
  success: boolean;
  message: string;
  reconciledValue?: number | undefined;
}

export interface EditorVerifyAllReport {
  uri?: string | undefined;
  summary?: {
    overallPassed?: boolean;
    totalErrors?: number;
    totalWarnings?: number;
  };
  polyglotDigitalThread?: {
    mode?: string;
    scenarioId?: string;
    scenarioTitle?: string;
    fileCount?: number;
    isSat?: boolean;
    variableLinks?: Array<{
      symbol: string;
      canonicalFqn: string;
      bindingMechanism: string;
      label: string;
      valueFormatted: string;
      boundsFormatted: string;
      unit: string;
      sourceDomain: string;
      targetDomains: string[];
      oracleName: string;
      status: "SAT" | "UNSAT" | "STALE";
      marginText: string;
      relation?: string;
      policy?: string;
      variant?: string;
    }>;
    portBindings?: Array<Record<string, unknown>>;
    conflicts?: Array<{ message?: string; explanation?: string; [key: string]: unknown }>;
    suggestedEdits?: Array<{
      uri?: string;
      fileIndex: number;
      fileName?: string;
      startLine?: number;
      startCol?: number;
      endLine?: number;
      endCol?: number;
      newText: string;
      description?: string;
    }>;
    hypergraphNodes?: Array<{ domainName: string; name: string; [key: string]: unknown }>;
  };
  stages?: Record<string, { passed?: boolean; [key: string]: unknown }>;
  [key: string]: unknown;
}

export async function getThreadGraph(): Promise<EditorThreadGraphResponse> {
  const c = await lsp();
  return c.sendRequest<EditorThreadGraphResponse>("modelscript/getThreadGraph");
}

export async function getBlastRadius(domain: string, nodeId: number): Promise<EditorBlastRadiusResult> {
  const c = await lsp();
  return c.sendRequest<EditorBlastRadiusResult>("modelscript/getBlastRadius", { domain, nodeId });
}

export async function reconcileThreadSlot(
  slot: number,
  strategy: "physics-simplex" | "source-wins" | "target-wins" | "custom" = "physics-simplex",
  customValue?: number,
): Promise<EditorReconcileResult> {
  const c = await lsp();
  return c.sendRequest<EditorReconcileResult>("modelscript/reconcileThreadSlot", {
    slot,
    strategy,
    ...(customValue !== undefined ? { customValue } : {}),
  });
}

export async function runVerification(uri: string): Promise<{ ok: boolean; error?: string | undefined }> {
  const c = await lsp();
  return c.sendRequest<{ ok: boolean; error?: string | undefined }>("modelscript/runVerification", { uri });
}

export async function verifyAll(uri: string): Promise<EditorVerifyAllReport> {
  const c = await lsp();
  return c.sendRequest<EditorVerifyAllReport>("modelscript/verifyAll", { uri });
}

export type EditorOnDemandLintMode = "all" | "formal" | "compiler";

export interface EditorOnDemandLintDiagnostic {
  range: {
    start: { line: number; character: number };
    end: { line: number; character: number };
  };
  severity: 1 | 2 | 3 | 4;
  code?: string | number | undefined;
  source?: string | undefined;
  message: string;
}

export interface EditorRunFormalLintsResult {
  ok: boolean;
  uri?: string | undefined;
  diagnostics: EditorOnDemandLintDiagnostic[];
  formalCount: number;
  compilerCount: number;
  durationMs?: number | undefined;
  error?: string | undefined;
}

export async function runFormalLints(
  uri: string,
  options?: {
    includeFormal?: boolean | undefined;
    includeCompilerLints?: boolean | undefined;
  },
): Promise<EditorRunFormalLintsResult> {
  const c = await lsp();
  return c.sendRequest<EditorRunFormalLintsResult>("modelscript/runFormalLints", {
    uri,
    includeFormal: options?.includeFormal ?? true,
    includeCompilerLints: options?.includeCompilerLints ?? true,
  });
}

// ────────────────────────────────────────────────────────────────────
// Domain Analysis, Requirements, Actions, REPL & Ontology RPCs
// ────────────────────────────────────────────────────────────────────

export interface EditorBltAnalysisResult {
  variables?: unknown[] | undefined;
  equations?: unknown[] | undefined;
  states?: string[] | undefined;
  blocks?: Array<{ index: number; isLoop: boolean; variables: string[]; equations: string[] }> | undefined;
  error?: string | undefined;
  [key: string]: unknown;
}

export interface EditorOptimizeModelResult {
  success?: boolean | undefined;
  status?: string | undefined;
  objectiveValue?: number | undefined;
  parameters?: Record<string, number> | undefined;
  messages?: string | undefined;
  error?: string | undefined;
  [key: string]: unknown;
}

export interface EditorMonteCarloResult {
  success?: boolean | undefined;
  numSamples?: number | undefined;
  statistics?: Record<string, unknown> | undefined;
  samples?: unknown[] | undefined;
  error?: string | undefined;
  [key: string]: unknown;
}

export interface EditorTrainSurrogateResult {
  success: boolean;
  metrics?: { trainMSE: number; valMSE: number; r2: number } | undefined;
  inputNames?: string[] | undefined;
  outputNames?: string[] | undefined;
  architecture?: string | undefined;
  wasmC?: string | undefined;
  modelDescriptionXml?: string | undefined;
  emccFlags?: string[] | undefined;
  exportedFunctions?: string[] | undefined;
  error?: string | undefined;
  [key: string]: unknown;
}

export interface EditorRequirementItem {
  id?: string | undefined;
  name?: string | undefined;
  text?: string | undefined;
  status?: string | undefined;
  uri?: string | undefined;
  [key: string]: unknown;
}

export interface EditorRtmMatrixResult {
  rowDomain?: string | undefined;
  colDomain?: string | undefined;
  rows: unknown[];
  cols: unknown[];
  links: Record<string, unknown>;
  analytics?: Record<string, unknown> | undefined;
  [key: string]: unknown;
}

export interface EditorContractHierarchyResult {
  contracts?: unknown[] | undefined;
  root?: unknown | undefined;
  error?: string | undefined;
  [key: string]: unknown;
}

export interface EditorLspActionInfo {
  id: string;
  languageId: string;
  command: string;
  title?: string | undefined;
  description?: string | undefined;
  category?: string | undefined;
  inputs?: unknown[] | undefined;
  output?: unknown | undefined;
  ui?: unknown | undefined;
  [key: string]: unknown;
}

export interface EditorReplEvaluateResult {
  status: "ok" | "error" | "incomplete" | string;
  result?: unknown | undefined;
  output?: string | undefined;
  error?: string | undefined;
  [key: string]: unknown;
}

export interface EditorOwl2ClassNode {
  iri?: string | undefined;
  label?: string | undefined;
  children?: EditorOwl2ClassNode[] | undefined;
  [key: string]: unknown;
}

export async function analyzeBltInEditor(uri: string, className?: string): Promise<EditorBltAnalysisResult | null> {
  const c = await lsp(inferLanguageIdFromUri(uri));
  return c.sendRequest<EditorBltAnalysisResult | null>("modelscript/analyzeBlt", {
    uri,
    ...(className !== undefined ? { className } : {}),
  });
}

export async function optimizeModelInEditor(params: Record<string, unknown>): Promise<EditorOptimizeModelResult> {
  const uri = typeof params.uri === "string" ? params.uri : undefined;
  const c = await lsp(inferLanguageIdFromUri(uri));
  return c.sendRequest<EditorOptimizeModelResult>("modelscript/optimizeModel", params);
}

export async function runMonteCarloInEditor(params: Record<string, unknown>): Promise<EditorMonteCarloResult> {
  const uri = typeof params.uri === "string" ? params.uri : undefined;
  const c = await lsp(inferLanguageIdFromUri(uri));
  return c.sendRequest<EditorMonteCarloResult>("modelscript/montecarlo", params);
}

export async function trainSurrogateInEditor(params: Record<string, unknown>): Promise<EditorTrainSurrogateResult> {
  const uri = typeof params.uri === "string" ? params.uri : undefined;
  const c = await lsp(inferLanguageIdFromUri(uri));
  return c.sendRequest<EditorTrainSurrogateResult>("modelscript/trainSurrogate", params);
}

export async function getRequirementsInEditor(uri?: string): Promise<EditorRequirementItem[]> {
  const c = await lsp(inferLanguageIdFromUri(uri));
  const res = await c.sendRequest<EditorRequirementItem[] | null>("modelscript/getRequirements", {
    uri: uri ?? "",
  });
  return Array.isArray(res) ? res : [];
}

export async function resolveMarkdownVarsInEditor(uri?: string): Promise<Record<string, string>> {
  const c = await lsp(inferLanguageIdFromUri(uri));
  const res = await c.sendRequest<{ values?: Record<string, string> } | null>("modelscript/resolveMarkdownVars", {
    ...(uri !== undefined ? { uri } : {}),
  });
  return res?.values && typeof res.values === "object" ? res.values : {};
}

export async function getRtmMatrixInEditor(params?: Record<string, unknown>): Promise<EditorRtmMatrixResult> {
  const uri = typeof params?.uri === "string" ? params.uri : undefined;
  const c = await lsp(inferLanguageIdFromUri(uri));
  return c.sendRequest<EditorRtmMatrixResult>("modelscript/getRtmMatrix", params ?? {});
}

export async function getContractHierarchyInEditor(uri?: string): Promise<EditorContractHierarchyResult | null> {
  const c = await lsp(inferLanguageIdFromUri(uri));
  return c.sendRequest<EditorContractHierarchyResult | null>("modelscript/getContractHierarchy", {
    ...(uri !== undefined ? { uri } : {}),
  });
}

export async function listLspActionsInEditor(uri?: string, languageId?: string): Promise<EditorLspActionInfo[]> {
  const c = await lsp(languageId ?? inferLanguageIdFromUri(uri));
  const res = await c.sendRequest<EditorLspActionInfo[] | null>("modelscript/listActions", {
    ...(uri !== undefined ? { uri } : {}),
    ...(languageId !== undefined ? { languageId } : {}),
  });
  return Array.isArray(res) ? res : [];
}

export async function evaluateReplInEditor(code: string, uri?: string): Promise<EditorReplEvaluateResult> {
  const c = await lsp(inferLanguageIdFromUri(uri));
  return c.sendRequest<EditorReplEvaluateResult>("modelscript/repl/evaluate", {
    input: code,
    ...(uri !== undefined ? { uri } : {}),
  });
}

export interface EditorRelationalTokenSpan {
  index: number;
  text: string;
  startOffset: number;
  endOffset: number;
  startLine: number;
  startColumn: number;
  endLine: number;
  endColumn: number;
  tokenId: number;
  groupId: number;
  relTypeId: number;
  relSign: number;
  symbolName?: string | undefined;
  symbolKind?: string | undefined;
  ontologyIri?: string | undefined;
}

export interface EditorGeneratorGroupSummary {
  groupId: number;
  label: string;
  primaryRelType: number;
  tokenCount: number;
  symbolName?: string | undefined;
  ontologyIri?: string | undefined;
  toleranceSpec?: { lower?: number | undefined; upper?: number | undefined; unit?: string | undefined } | undefined;
}

export interface EditorRelationalHypergraphRecord {
  exampleId: string;
  uri: string;
  dialect: string;
  mInit: number;
  tokenIds: number[];
  groupIds: number[];
  relTypeIds: number[];
  relSigns: number[];
  spans: EditorRelationalTokenSpan[];
  groups: EditorGeneratorGroupSummary[];
}

export interface EditorHypergraphTokenOverride {
  tokenIndex?: number | undefined;
  symbolName?: string | undefined;
  groupId?: number | undefined;
  relTypeId?: number | undefined;
  relSign?: -1 | 0 | 1 | undefined;
  ontologyIri?: string | undefined;
  toleranceSpec?: { lower?: number | undefined; upper?: number | undefined; unit?: string | undefined } | undefined;
}

export interface EditorRelationalHypergraphResponse {
  success: boolean;
  record?: EditorRelationalHypergraphRecord | undefined;
  cached?: boolean | undefined;
  error?: string | undefined;
}

export async function getRelationalHypergraphInEditor(
  uri: string,
  options?: {
    source?: string | undefined;
    dialect?: string | undefined;
    overrides?: EditorHypergraphTokenOverride[] | undefined;
  },
): Promise<EditorRelationalHypergraphResponse> {
  const c = await lsp(options?.dialect ?? inferLanguageIdFromUri(uri));
  return c.sendRequest<EditorRelationalHypergraphResponse>("modelscript/getRelationalHypergraph", {
    uri,
    ...(options?.source !== undefined ? { source: options.source } : {}),
    ...(options?.dialect !== undefined ? { dialect: options.dialect } : {}),
    ...(options?.overrides !== undefined ? { overrides: options.overrides } : {}),
  });
}
