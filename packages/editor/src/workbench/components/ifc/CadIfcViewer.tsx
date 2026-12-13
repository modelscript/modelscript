// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  applyIfcPlacementTransform,
  compileIfcDocument,
  detectIfcClashes,
  extractParamString,
  indexIfcDocument,
  lintIfcContent,
  parseIdsXml,
  resizeIfcElement,
  sliceAllDocumentFloorplans,
  updateIfcPropertyValue,
  validateIfcAgainstIds,
  verifyIfcBuildingCodesSync,
  type IfcClashReportItem,
  type IfcDiagnostic,
  type IfcDocumentIndex,
  type IfcEntityRecord,
  type IfcFloorplanSegment,
  type IfcFloorplanSlice,
  type IfcFloorplanSpace,
  type IfcPropertySet,
  type IfcPropertyValue,
  type IfcQuantitySet,
  type IfcQuantityValue,
  type IfcSerializedMesh,
  type IfcSpatialNode,
  type IfcVerificationWitness,
} from "@modelscript/ifc";
import {
  createWasmParser as createIfcWasmParser,
  getPreloadedWasmParser,
  registerPreloadedWasmParser,
} from "@modelscript/ifc/parser";
import {
  AlertIcon,
  CheckCircleIcon,
  CheckIcon,
  ChecklistIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CopyIcon,
  PackageIcon,
  SearchIcon,
  StackIcon,
  TableIcon,
  ToolsIcon,
} from "@primer/octicons-react";
import { Button, Text } from "@primer/react";
import React, { useCallback, useEffect, useMemo, useState } from "react";
import Box from "../../../internal/Box";
import Spinner from "../../../internal/Spinner";
import { CadIfcViewer3D } from "./CadIfcViewer3D";

export type IfcViewTab = "3d" | "floorplan" | "spatial" | "properties" | "compliance";

export interface IfcFooterTabItem {
  id: string;
  label: string;
  icon: React.ReactNode;
  count?: number | undefined;
  title?: string | undefined;
}

export interface CadIfcViewConfig {
  id?: string | number | undefined;
  artifactId?: string | number | undefined;
  url?: string | undefined;
  ifcUrl?: string | undefined;
  fileUrl?: string | undefined;
  downloadUrl?: string | undefined;
  path?: string | undefined;
  title?: string | undefined;
  modelName?: string | undefined;
  filename?: string | undefined;
  code?: string | undefined;
  ifcCode?: string | undefined;
  ifcSource?: string | undefined;
  source?: string | undefined;
  content?: string | undefined;
  idsXml?: string | undefined;
  minClearanceM?: number | undefined;
  standalone?: boolean | undefined;
  [key: string]: unknown;
}

export interface CadIfcViewerProps {
  artifactId?: string | number | undefined;
  code?: string | undefined;
  viewConfig?: CadIfcViewConfig | null | undefined;
  isDark?: boolean | undefined;
  isFullScreen?: boolean | undefined;
  height?: string | undefined;
  hasFooterSlot?: boolean | undefined;
  renderTabStrip?:
    | ((tabs: IfcFooterTabItem[], activeTab: IfcViewTab, onChangeTab: (id: IfcViewTab) => void) => React.ReactNode)
    | undefined;
  onCodeChange?: ((nextCode: string) => void) | undefined;
}

interface AnalyzedIfcModel {
  index: IfcDocumentIndex;
  meshes: IfcSerializedMesh[];
  floorplans: IfcFloorplanSlice[];
  diagnostics: IfcDiagnostic[];
  clashes: IfcClashReportItem[];
  witnesses: IfcVerificationWitness[];
}

interface ElementRow {
  id: number;
  rawId: string;
  ifcType: string;
  name: string;
  globalId: string;
  storeyId?: number | undefined;
  storeyName: string;
  materials: string[];
  psetCount: number;
  qtoCount: number;
  classificationsCount: number;
}

interface FloorplanSelection {
  kind: "segment" | "space";
  entityId: number;
  ifcType: string;
  name: string;
  detail: string;
}

const SPATIAL_TYPES = new Set<string>([
  "IFCPROJECT",
  "IFCSITE",
  "IFCBUILDING",
  "IFCBUILDINGSTOREY",
  "IFCSPACE",
  "IFCEXTERNALSPATIALELEMENT",
  "IFCZONE",
  "IFCSPATIALZONE",
  "IFCFACILITY",
  "IFCFACILITYPART",
]);

function markArtifactReady(): void {
  if (typeof window !== "undefined") {
    (window as unknown as Record<string, unknown>)["__ARTIFACT_READY"] = true;
  }
}

function getInlineIfcSource(viewConfig?: CadIfcViewConfig | null): string {
  if (!viewConfig || typeof viewConfig !== "object") return "";
  const candidate =
    viewConfig.code ?? viewConfig.ifcCode ?? viewConfig.ifcSource ?? viewConfig.source ?? viewConfig.content ?? "";
  return typeof candidate === "string" ? candidate : "";
}

function getIfcSourceUrl(viewConfig?: CadIfcViewConfig | null): string {
  if (!viewConfig || typeof viewConfig !== "object") return "";
  const candidate =
    viewConfig.url ?? viewConfig.ifcUrl ?? viewConfig.fileUrl ?? viewConfig.downloadUrl ?? viewConfig.path ?? "";
  return typeof candidate === "string" ? candidate : "";
}

function extractEntityLabel(entity: IfcEntityRecord): { name: string; globalId: string } {
  const globalId = extractParamString(entity.args[0]) ?? "";
  const name = extractParamString(entity.args[2]) ?? extractParamString(entity.args[1]) ?? `#${entity.id}`;
  return { name, globalId };
}

function segmentStrokeStyle(ifcType: string, isDark: boolean): { color: string; width: number; dash?: string } {
  const upper = ifcType.toUpperCase();
  if (upper.startsWith("IFCWALL") || upper.startsWith("IFCCURTAINWALL")) {
    return { color: isDark ? "#e2e8f0" : "#1e293b", width: 2.8 };
  }
  if (upper.startsWith("IFCDOOR")) {
    return { color: "#10b981", width: 2.4 };
  }
  if (upper.startsWith("IFCWINDOW")) {
    return { color: "#38bdf8", width: 2.4 };
  }
  if (upper.startsWith("IFCCOLUMN")) {
    return { color: "#f59e0b", width: 3.0 };
  }
  if (upper.startsWith("IFCOPENING")) {
    return { color: "#f43f5e", width: 1.4, dash: "4 3" };
  }
  if (upper.startsWith("IFCDUCT") || upper.startsWith("IFCPIPE") || upper.startsWith("IFCCABLE")) {
    return { color: "#a855f7", width: 2.0 };
  }
  return { color: isDark ? "#64748b" : "#94a3b8", width: 1.5 };
}

function computeSliceBounds(slice: IfcFloorplanSlice | undefined): {
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
  width: number;
  height: number;
} {
  if (!slice) {
    return { minX: -5, maxX: 5, minY: -5, maxY: 5, width: 10, height: 10 };
  }
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;

  for (const seg of slice.segments) {
    if (seg.x1 < minX) minX = seg.x1;
    if (seg.x1 > maxX) maxX = seg.x1;
    if (seg.x2 < minX) minX = seg.x2;
    if (seg.x2 > maxX) maxX = seg.x2;
    if (seg.y1 < minY) minY = seg.y1;
    if (seg.y1 > maxY) maxY = seg.y1;
    if (seg.y2 < minY) minY = seg.y2;
    if (seg.y2 > maxY) maxY = seg.y2;
  }

  for (const space of slice.spaces) {
    for (const [x, y] of space.polygon) {
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
  }

  if (!Number.isFinite(minX) || !Number.isFinite(maxX) || !Number.isFinite(minY) || !Number.isFinite(maxY)) {
    return { minX: -5, maxX: 5, minY: -5, maxY: 5, width: 10, height: 10 };
  }

  const rawW = Math.max(1, maxX - minX);
  const rawH = Math.max(1, maxY - minY);
  const pad = Math.max(rawW, rawH) * 0.12;
  return {
    minX: minX - pad,
    maxX: maxX + pad,
    minY: minY - pad,
    maxY: maxY + pad,
    width: rawW + pad * 2,
    height: rawH + pad * 2,
  };
}

function collectSubtreeElementIds(node: IfcSpatialNode, out: Set<number>): void {
  out.add(node.id);
  for (const id of node.containedElementIds) {
    out.add(id);
  }
  for (const child of node.children) {
    collectSubtreeElementIds(child, out);
  }
}

function formatPropertyValue(val: string | number | boolean | null): string {
  if (val === null) return "null";
  if (typeof val === "boolean") return val ? "TRUE" : "FALSE";
  if (typeof val === "number") return Number.isInteger(val) ? String(val) : val.toFixed(4).replace(/\.?0+$/, "");
  return val;
}

let ifcWasmPreloadPromise: Promise<void> | null = null;

function ensureBrowserIfcWasmParser(): Promise<void> {
  if (typeof window === "undefined" || getPreloadedWasmParser("ifc")) {
    return Promise.resolve();
  }
  if (!ifcWasmPreloadPromise) {
    const origin = window.location?.origin && window.location.origin !== "null" ? window.location.origin : "";
    ifcWasmPreloadPromise = createIfcWasmParser(`${origin}/lsp/server/dist/modelscript-core.wasm`, {
      tablesBlob: `${origin}/lsp/server/dist/ifc.tables.bin`,
    })
      .then(({ parser, facade }) => {
        registerPreloadedWasmParser("ifc", parser, facade);
      })
      .catch((err) => {
        ifcWasmPreloadPromise = null;
        throw err;
      });
  }
  return ifcWasmPreloadPromise;
}

export const CadIfcViewer: React.FC<CadIfcViewerProps> = ({
  artifactId: _artifactId,
  code,
  viewConfig,
  isDark = false,
  isFullScreen = false,
  height,
  hasFooterSlot = false,
  renderTabStrip,
  onCodeChange,
}) => {
  const hasFooter = Boolean(hasFooterSlot);
  const resolvedHeight = height ?? (isFullScreen ? "100%" : "460px");

  const [activeTab, setActiveTab] = useState<IfcViewTab>("3d");
  const [ifcSource, setIfcSource] = useState<string>(() => code ?? getInlineIfcSource(viewConfig));
  const [editedCode, setEditedCode] = useState<string>(() => code ?? getInlineIfcSource(viewConfig));
  const [editHistory, setEditHistory] = useState<string[]>([]);
  const [selected3dEntityId, setSelected3dEntityId] = useState<number | null>(null);
  const [isLoading, setIsLoading] = useState<boolean>(false);
  const [fetchError, setFetchError] = useState<string | null>(null);
  const [wasmReady, setWasmReady] = useState<boolean>(
    () => typeof window === "undefined" || Boolean(getPreloadedWasmParser("ifc")),
  );
  const [wasmError, setWasmError] = useState<string | null>(null);

  useEffect(() => {
    if (wasmReady) return;
    let cancelled = false;
    ensureBrowserIfcWasmParser()
      .then(() => {
        if (!cancelled) setWasmReady(true);
      })
      .catch((err) => {
        if (!cancelled) {
          setWasmError(err instanceof Error ? err.message : "Failed to load IFC WASM parser.");
        }
      });
    return () => {
      cancelled = true;
    };
  }, [wasmReady]);

  // Floorplan state
  const [selectedStoreyId, setSelectedStoreyId] = useState<number | null>(null);
  const [showSpaces, setShowSpaces] = useState<boolean>(true);
  const [showOpenings, setShowOpenings] = useState<boolean>(true);
  const [showLabels, setShowLabels] = useState<boolean>(true);
  const [zoomScale, setZoomScale] = useState<number>(1);
  const [panOffset, setPanOffset] = useState<{ x: number; y: number }>({ x: 0, y: 0 });
  const [dragStart, setDragStart] = useState<{ x: number; y: number } | null>(null);
  const [floorplanSelection, setFloorplanSelection] = useState<FloorplanSelection | null>(null);

  // Spatial & Element table state
  const [selectedSpatialNodeId, setSelectedSpatialNodeId] = useState<number | null>(null);
  const [expandedNodes, setExpandedNodes] = useState<Record<number, boolean>>({});
  const [elementSearch, setElementSearch] = useState<string>("");
  const [showOnlyPhysical, setShowOnlyPhysical] = useState<boolean>(true);

  // Property Inspector state
  const [selectedPropertyEntityId, setSelectedPropertyEntityId] = useState<number | null>(null);
  const [propertySearch, setPropertySearch] = useState<string>("");

  // Compliance state
  const [diagFilter, setDiagFilter] = useState<"all" | "error" | "warning" | "info">("all");
  const [expandedWitnessId, setExpandedWitnessId] = useState<string | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const sourceUrl = getIfcSourceUrl(viewConfig);

  // Synchronize inline code changes
  useEffect(() => {
    const inline = typeof code === "string" ? code : getInlineIfcSource(viewConfig);
    if (inline.trim().length > 0 && inline !== editedCode) {
      setIfcSource(inline);
      setEditedCode(inline);
      setEditHistory([]);
      setFetchError(null);
    }
  }, [code, viewConfig, editedCode]);

  // Fetch IFC SPF content from URL when not provided inline
  useEffect(() => {
    const inline = typeof code === "string" ? code : getInlineIfcSource(viewConfig);
    if (inline.trim().length > 0 || ifcSource.trim().length > 0) {
      markArtifactReady();
      return;
    }
    if (!sourceUrl) {
      markArtifactReady();
      return;
    }

    let cancelled = false;
    setIsLoading(true);
    setFetchError(null);

    async function loadIfc(): Promise<void> {
      try {
        let res = await fetch(sourceUrl);
        if (!res.ok && !sourceUrl.startsWith("http") && !sourceUrl.startsWith("/api")) {
          res = await fetch(`/api${sourceUrl.startsWith("/") ? "" : "/"}${sourceUrl}`);
        }
        if (!res.ok) {
          throw new Error(`HTTP ${res.status} fetching IFC document`);
        }
        const text = await res.text();
        if (!cancelled) {
          setIfcSource(text);
          setEditedCode(text);
          setEditHistory([]);
          markArtifactReady();
        }
      } catch (err) {
        if (!cancelled) {
          setFetchError(err instanceof Error ? err.message : String(err));
          markArtifactReady();
        }
      } finally {
        if (!cancelled) {
          setIsLoading(false);
        }
      }
    }

    void loadIfc();
    return () => {
      cancelled = true;
    };
  }, [sourceUrl, code, viewConfig, ifcSource]);

  const idsXmlProp = typeof viewConfig?.idsXml === "string" ? viewConfig.idsXml : "";
  const minClearanceMProp =
    typeof viewConfig?.minClearanceM === "number" && Number.isFinite(viewConfig.minClearanceM)
      ? viewConfig.minClearanceM
      : 0;

  const analysis = useMemo<{ model: AnalyzedIfcModel | null; error?: string }>(() => {
    if (!wasmReady || !editedCode.trim()) return { model: null };
    try {
      const index = indexIfcDocument(editedCode);
      const meshes = compileIfcDocument(index, { applyVoids: true });
      const floorplans = sliceAllDocumentFloorplans(index, meshes);
      const baseDiagnostics = lintIfcContent(editedCode, index);
      let diagnostics = baseDiagnostics;
      if (idsXmlProp.trim().length > 0) {
        const specs = parseIdsXml(idsXmlProp);
        if (specs.length > 0) {
          diagnostics = [...baseDiagnostics, ...validateIfcAgainstIds(index, specs)];
        }
      }
      const clashes = detectIfcClashes(meshes, { index, minClearanceM: minClearanceMProp });
      const witnesses = verifyIfcBuildingCodesSync(index);
      return {
        model: { index, meshes, floorplans, diagnostics, clashes, witnesses },
      };
    } catch (err) {
      return {
        model: null,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }, [editedCode, idsXmlProp, minClearanceMProp, wasmReady]);

  const model = analysis.model;

  // Initialize default storey and property entity when model changes
  useEffect(() => {
    if (!model) return;
    if (model.floorplans.length > 0 && !model.floorplans.some((f) => f.storeyId === selectedStoreyId)) {
      setSelectedStoreyId(model.floorplans[0]!.storeyId);
    }
    if (selectedPropertyEntityId === null) {
      const firstWithProps = model.index.propertySetsByElementId.keys().next().value as number | undefined;
      const firstWithQty = model.index.quantitiesByElementId.keys().next().value as number | undefined;
      const fallback = firstWithProps ?? firstWithQty ?? model.index.entities[0]?.id ?? null;
      if (fallback !== null) setSelectedPropertyEntityId(fallback);
    }
  }, [model, selectedStoreyId, selectedPropertyEntityId]);

  const activeSlice = useMemo(() => {
    if (!model || model.floorplans.length === 0) return undefined;
    return model.floorplans.find((f) => f.storeyId === selectedStoreyId) ?? model.floorplans[0];
  }, [model, selectedStoreyId]);

  const sliceBounds = useMemo(() => computeSliceBounds(activeSlice), [activeSlice]);

  const storeyNameMap = useMemo(() => {
    const map = new Map<number, string>();
    if (!model) return map;
    for (const ent of model.index.entitiesByType.get("IFCBUILDINGSTOREY") ?? []) {
      map.set(ent.id, extractEntityLabel(ent).name);
    }
    return map;
  }, [model]);

  const elementRows = useMemo<ElementRow[]>(() => {
    if (!model) return [];
    const { index } = model;
    const rows: ElementRow[] = [];
    for (const ent of index.entities) {
      const isSpatial = SPATIAL_TYPES.has(ent.type);
      const hasStorey = index.containedInStoreyByElementId.has(ent.id);
      const psets = index.propertySetsByElementId.get(ent.id) ?? [];
      const qtos = index.quantitiesByElementId.get(ent.id) ?? [];
      const materials = index.materialsByElementId.get(ent.id) ?? [];
      const classifications = index.classificationsByElementId.get(ent.id) ?? [];
      const isPhysicalOrBim =
        isSpatial ||
        hasStorey ||
        psets.length > 0 ||
        qtos.length > 0 ||
        materials.length > 0 ||
        ent.type.startsWith("IFCWALL") ||
        ent.type.startsWith("IFCDOOR") ||
        ent.type.startsWith("IFCWINDOW") ||
        ent.type.startsWith("IFCSLAB") ||
        ent.type.startsWith("IFCBEAM") ||
        ent.type.startsWith("IFCCOLUMN") ||
        ent.type.startsWith("IFCDUCT") ||
        ent.type.startsWith("IFCPIPE") ||
        ent.type.startsWith("IFCCABLE");

      if (showOnlyPhysical && !isPhysicalOrBim) continue;

      const { name, globalId } = extractEntityLabel(ent);
      const storeyId = index.containedInStoreyByElementId.get(ent.id);
      rows.push({
        id: ent.id,
        rawId: ent.rawId,
        ifcType: ent.type,
        name,
        globalId,
        storeyId,
        storeyName: storeyId !== undefined ? (storeyNameMap.get(storeyId) ?? `#${storeyId}`) : "—",
        materials,
        psetCount: psets.length,
        qtoCount: qtos.length,
        classificationsCount: classifications.length,
      });
    }
    return rows;
  }, [model, showOnlyPhysical, storeyNameMap]);

  const spatialSubtreeFilter = useMemo<Set<number> | null>(() => {
    if (!model || selectedSpatialNodeId === null) return null;
    const stack: IfcSpatialNode[] = [...model.index.spatialTree];
    while (stack.length > 0) {
      const node = stack.pop()!;
      if (node.id === selectedSpatialNodeId) {
        const set = new Set<number>();
        collectSubtreeElementIds(node, set);
        return set;
      }
      for (const child of node.children) stack.push(child);
    }
    return null;
  }, [model, selectedSpatialNodeId]);

  const filteredElementRows = useMemo(() => {
    const q = elementSearch.trim().toLowerCase();
    return elementRows.filter((row) => {
      if (spatialSubtreeFilter && !spatialSubtreeFilter.has(row.id)) return false;
      if (!q) return true;
      return (
        row.rawId.toLowerCase().includes(q) ||
        row.ifcType.toLowerCase().includes(q) ||
        row.name.toLowerCase().includes(q) ||
        row.globalId.toLowerCase().includes(q) ||
        row.storeyName.toLowerCase().includes(q)
      );
    });
  }, [elementRows, spatialSubtreeFilter, elementSearch]);

  const propertyInspectableEntities = useMemo(() => {
    if (!model) return [];
    const { index } = model;
    const q = propertySearch.trim().toLowerCase();
    const list: Array<{
      id: number;
      rawId: string;
      ifcType: string;
      name: string;
      psetCount: number;
      qtoCount: number;
    }> = [];

    for (const ent of index.entities) {
      const psets = index.propertySetsByElementId.get(ent.id) ?? [];
      const qtos = index.quantitiesByElementId.get(ent.id) ?? [];
      const mats = index.materialsByElementId.get(ent.id) ?? [];
      const cls = index.classificationsByElementId.get(ent.id) ?? [];
      if (psets.length === 0 && qtos.length === 0 && mats.length === 0 && cls.length === 0) continue;
      const { name } = extractEntityLabel(ent);
      if (
        q &&
        !ent.rawId.toLowerCase().includes(q) &&
        !ent.type.toLowerCase().includes(q) &&
        !name.toLowerCase().includes(q)
      ) {
        continue;
      }
      list.push({
        id: ent.id,
        rawId: ent.rawId,
        ifcType: ent.type,
        name,
        psetCount: psets.length,
        qtoCount: qtos.length,
      });
    }
    return list;
  }, [model, propertySearch]);

  const selectedEntityDetails = useMemo<{
    entity: IfcEntityRecord;
    name: string;
    globalId: string;
    psets: IfcPropertySet[];
    qtos: IfcQuantitySet[];
    materials: string[];
    classifications: Array<{ system?: string; itemReference: string; name?: string }>;
  } | null>(() => {
    if (!model || selectedPropertyEntityId === null) return null;
    const ent = model.index.entitiesById.get(selectedPropertyEntityId);
    if (!ent) return null;
    const { name, globalId } = extractEntityLabel(ent);
    return {
      entity: ent,
      name,
      globalId,
      psets: model.index.propertySetsByElementId.get(ent.id) ?? [],
      qtos: model.index.quantitiesByElementId.get(ent.id) ?? [],
      materials: model.index.materialsByElementId.get(ent.id) ?? [],
      classifications: model.index.classificationsByElementId.get(ent.id) ?? [],
    };
  }, [model, selectedPropertyEntityId]);

  const filteredDiagnostics = useMemo(() => {
    if (!model) return [];
    if (diagFilter === "all") return model.diagnostics;
    return model.diagnostics.filter((d) => d.severity === diagFilter);
  }, [model, diagFilter]);

  const openEntityProperties = useCallback((entityId: number) => {
    setSelectedPropertyEntityId(entityId);
    setActiveTab("properties");
  }, []);

  const handleApplySourceEdit = useCallback(
    (nextCode: string) => {
      if (nextCode === editedCode) return;
      setEditHistory((prev) => [...prev.slice(-24), editedCode]);
      setEditedCode(nextCode);
      onCodeChange?.(nextCode);
    },
    [editedCode, onCodeChange],
  );

  const handleUndoEdit = useCallback(() => {
    setEditHistory((prev) => {
      if (prev.length === 0) return prev;
      const previous = prev[prev.length - 1]!;
      setEditedCode(previous);
      onCodeChange?.(previous);
      return prev.slice(0, -1);
    });
  }, [onCodeChange]);

  const handleResetEdits = useCallback(() => {
    if (editedCode === ifcSource) return;
    setEditHistory((prev) => [...prev.slice(-24), editedCode]);
    setEditedCode(ifcSource);
    onCodeChange?.(ifcSource);
  }, [editedCode, ifcSource, onCodeChange]);

  const handleAutoRepairModel = useCallback(() => {
    if (!model || !editedCode.trim()) return;
    let nextText = editedCode;
    const repairedDoorIds = new Set<number>();
    const movedClashIds = new Set<number>();

    for (const witness of model.witnesses) {
      if (witness.passed) continue;
      if (witness.category === "egress") {
        for (const eid of witness.entityIds) {
          if (repairedDoorIds.has(eid)) continue;
          const ent = model.index.entitiesById.get(eid);
          if (ent && (ent.type === "IFCDOOR" || ent.type === "IFCDOORSTANDARDCASE")) {
            repairedDoorIds.add(eid);
            try {
              nextText = resizeIfcElement(nextText, eid, { width: 0.95 }).text;
            } catch {
              // Skip elements lacking editable dimensions
            }
          }
        }
      } else if (witness.category === "fire") {
        for (const eid of witness.entityIds) {
          const ent = model.index.entitiesById.get(eid);
          if (!ent) continue;
          const psetName = ent.type.startsWith("IFCDOOR")
            ? "Pset_DoorCommon"
            : ent.type.startsWith("IFCWALL")
              ? "Pset_WallCommon"
              : null;
          if (psetName) {
            try {
              nextText = updateIfcPropertyValue(nextText, eid, psetName, "FireRating", "2 hr", "IFCLABEL").text;
            } catch {
              // Skip if property update fails
            }
          }
        }
      } else if (witness.category === "envelope") {
        for (const eid of witness.entityIds) {
          const ent = model.index.entitiesById.get(eid);
          if (!ent) continue;
          if (ent.type.startsWith("IFCWINDOW")) {
            try {
              nextText = updateIfcPropertyValue(
                nextText,
                eid,
                "Pset_WindowCommon",
                "ThermalTransmittance",
                1.3,
                "IFCREAL",
              ).text;
            } catch {
              // Skip if property update fails
            }
          } else if (ent.type.startsWith("IFCWALL")) {
            try {
              nextText = updateIfcPropertyValue(
                nextText,
                eid,
                "Pset_WallCommon",
                "ThermalTransmittance",
                0.22,
                "IFCREAL",
              ).text;
            } catch {
              // Skip if property update fails
            }
          }
        }
      }
    }

    for (const clash of model.clashes) {
      const aType = clash.elementA.ifcType.toUpperCase();
      const bType = clash.elementB.ifcType.toUpperCase();
      const isAMep =
        aType.startsWith("IFCDUCT") ||
        aType.startsWith("IFCPIPE") ||
        aType.startsWith("IFCCABLE") ||
        aType.startsWith("IFCFLOW") ||
        aType.startsWith("IFCFURNISHING");
      const isBMep =
        bType.startsWith("IFCDUCT") ||
        bType.startsWith("IFCPIPE") ||
        bType.startsWith("IFCCABLE") ||
        bType.startsWith("IFCFLOW") ||
        bType.startsWith("IFCFURNISHING");
      const targetId = isAMep && !isBMep ? clash.elementA.id : clash.elementB.id;
      if (movedClashIds.has(targetId)) continue;
      movedClashIds.add(targetId);

      const minZ = clash.overlapAabb.min[2] ?? 0;
      const maxZ = clash.overlapAabb.max[2] ?? 0;
      const clearZ = Math.max(0.1, maxZ - minZ + 0.08);
      try {
        nextText = applyIfcPlacementTransform(nextText, targetId, [0, 0, clearZ]).text;
      } catch {
        // Skip elements without editable placement
      }
    }

    if (nextText !== editedCode) {
      handleApplySourceEdit(nextText);
    }
  }, [model, editedCode, handleApplySourceEdit]);

  const handleCopyText = useCallback((key: string, text: string) => {
    if (typeof navigator !== "undefined" && navigator.clipboard) {
      void navigator.clipboard.writeText(text);
    }
    setCopiedKey(key);
    setTimeout(() => setCopiedKey(null), 1600);
  }, []);

  const toggleSpatialExpand = useCallback((id: number) => {
    setExpandedNodes((prev) => ({ ...prev, [id]: !(prev[id] ?? true) }));
  }, []);

  const complianceAlertCount = useMemo(() => {
    if (!model) return 0;
    const failedWitnesses = model.witnesses.filter((w) => !w.passed).length;
    const errorsAndWarnings = model.diagnostics.filter(
      (d) => d.severity === "error" || d.severity === "warning",
    ).length;
    return failedWitnesses + model.clashes.length + errorsAndWarnings;
  }, [model]);

  const meshCount = model?.meshes.length;
  const floorplanCount = model?.floorplans.length;

  const tabs: IfcFooterTabItem[] = useMemo(
    () => [
      {
        id: "3d",
        label: "3D BIM",
        icon: <PackageIcon size={14} />,
        count: meshCount,
      },
      {
        id: "floorplan",
        label: "Floorplan",
        icon: <StackIcon size={14} />,
        count: floorplanCount,
      },
      {
        id: "spatial",
        label: "Spatial",
        icon: <TableIcon size={14} />,
        count: elementRows.length,
      },
      {
        id: "properties",
        label: "Properties",
        icon: <ToolsIcon size={14} />,
        count: propertyInspectableEntities.length,
      },
      {
        id: "compliance",
        label: "Compliance",
        icon: <ChecklistIcon size={14} />,
        count: complianceAlertCount,
      },
    ],
    [meshCount, floorplanCount, elementRows.length, propertyInspectableEntities.length, complianceAlertCount],
  );

  const surfaceBg = isDark ? "#0d1117" : "#ffffff";
  const subtleBg = isDark ? "#161b22" : "#f6f8fa";
  const borderCol = isDark ? "#30363d" : "#d0d7de";
  const textPrimary = isDark ? "#e6edf3" : "#1f2328";
  const textMuted = isDark ? "#8b949e" : "#656d76";

  const renderSpatialTreeNodes = (nodes: IfcSpatialNode[], depth = 0): React.ReactNode => {
    return nodes.map((node) => {
      const hasChildren = node.children.length > 0;
      const isExpanded = expandedNodes[node.id] ?? true;
      const isSelected = selectedSpatialNodeId === node.id;
      return (
        <div key={node.id}>
          <div
            onClick={() => setSelectedSpatialNodeId(isSelected ? null : node.id)}
            style={{
              display: "flex",
              alignItems: "center",
              gap: "6px",
              padding: `5px 8px 5px ${8 + depth * 16}px`,
              cursor: "pointer",
              borderRadius: "6px",
              background: isSelected ? "rgba(56, 189, 248, 0.14)" : "transparent",
              border: isSelected ? "1px solid rgba(56, 189, 248, 0.4)" : "1px solid transparent",
              fontSize: "12px",
              color: textPrimary,
            }}
          >
            {hasChildren ? (
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  toggleSpatialExpand(node.id);
                }}
                aria-label={isExpanded ? "Collapse spatial node" : "Expand spatial node"}
                style={{
                  background: "none",
                  border: "none",
                  color: textMuted,
                  cursor: "pointer",
                  padding: 0,
                  display: "inline-flex",
                }}
              >
                {isExpanded ? <ChevronDownIcon size={13} /> : <ChevronRightIcon size={13} />}
              </button>
            ) : (
              <span style={{ width: "13px", display: "inline-block" }} />
            )}
            <span
              style={{
                fontFamily: "var(--font-mono, monospace)",
                fontSize: "10.5px",
                color: "#38bdf8",
                fontWeight: 600,
              }}
            >
              {node.ifcType}
            </span>
            <span style={{ fontWeight: 600, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
              {node.name || `#${node.id}`}
            </span>
            {node.elevationM !== undefined && (
              <span
                style={{
                  fontFamily: "var(--font-mono, monospace)",
                  fontSize: "10.5px",
                  color: textMuted,
                  marginLeft: "auto",
                }}
              >
                {node.elevationM.toFixed(2)} m
              </span>
            )}
            <span
              style={{
                fontSize: "10px",
                padding: "1px 6px",
                borderRadius: "999px",
                background: subtleBg,
                border: `1px solid ${borderCol}`,
                color: textMuted,
                marginLeft: node.elevationM !== undefined ? "4px" : "auto",
              }}
            >
              {node.containedElementIds.length}
            </span>
          </div>
          {hasChildren && isExpanded && renderSpatialTreeNodes(node.children, depth + 1)}
        </div>
      );
    });
  };

  const defaultTabStrip = (
    <div
      role="tablist"
      aria-label="IFC Viewer Tabs"
      style={{ display: "inline-flex", alignItems: "center", gap: "2px", minWidth: 0 }}
    >
      {tabs.map((t) => {
        const isActive = t.id === activeTab;
        const tip = t.count !== undefined ? `${t.title ?? t.label} (${t.count})` : (t.title ?? t.label);
        return (
          <button
            key={t.id}
            type="button"
            role="tab"
            aria-selected={isActive}
            aria-label={tip}
            title={tip}
            onClick={() => setActiveTab(t.id as IfcViewTab)}
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: "6px",
              height: "28px",
              padding: isActive ? "0 10px" : "0 8px",
              border: "1px solid transparent",
              borderRadius: "6px",
              background: isActive ? "rgba(14, 116, 144, 0.14)" : "transparent",
              color: isActive ? "#0ea5e9" : textMuted,
              fontSize: "12px",
              fontWeight: 600,
              lineHeight: "16px",
              whiteSpace: "nowrap",
              cursor: "pointer",
            }}
          >
            {t.icon}
            {isActive && <span>{t.label}</span>}
            {isActive && t.count !== undefined && (
              <span
                style={{
                  fontSize: "10.5px",
                  fontWeight: 700,
                  padding: "0 5px",
                  borderRadius: "9999px",
                  background: surfaceBg,
                  border: `1px solid ${borderCol}`,
                  color: textMuted,
                }}
              >
                {t.count}
              </span>
            )}
          </button>
        );
      })}
    </div>
  );

  if (isLoading || (!wasmReady && !wasmError)) {
    return (
      <Box
        data-testid="cad-ifc-viewer-loading"
        display="flex"
        flexDirection="column"
        alignItems="center"
        justifyContent="center"
        width="100%"
        height={resolvedHeight}
        bg={surfaceBg}
        color={textMuted}
        gap={2}
      >
        <Spinner size="medium" />
        <Text style={{ fontSize: "13px" }}>Parsing & compiling IFC BIM model…</Text>
      </Box>
    );
  }

  if (wasmError || fetchError || analysis.error || !model) {
    return (
      <Box
        data-testid="cad-ifc-viewer-error"
        role="alert"
        display="flex"
        flexDirection="column"
        alignItems="center"
        justifyContent="center"
        width="100%"
        height={resolvedHeight}
        bg={surfaceBg}
        color={textMuted}
        gap={2}
        style={{ padding: "24px", textAlign: "center", fontSize: "13px" }}
      >
        <AlertIcon size={20} />
        <span>{wasmError ?? fetchError ?? analysis.error ?? "No IFC SPF content available for this artifact."}</span>
      </Box>
    );
  }

  const allCodesPass = model.witnesses.every((w) => w.passed);

  return (
    <Box
      data-testid="cad-ifc-viewer"
      display="flex"
      flexDirection="column"
      width="100%"
      height={resolvedHeight}
      bg={surfaceBg}
      color={textPrimary}
      style={{
        border: isFullScreen || hasFooter ? "none" : `1px solid ${borderCol}`,
        borderRadius: isFullScreen || hasFooter ? "0" : "8px",
        overflow: "hidden",
        position: "relative",
      }}
    >
      {hasFooter && renderTabStrip ? (
        renderTabStrip(tabs, activeTab, setActiveTab)
      ) : (
        <Box
          px={2}
          py={1}
          display="flex"
          alignItems="center"
          justifyContent="space-between"
          gap={2}
          bg={subtleBg}
          style={{ borderBottom: `1px solid ${borderCol}`, flexWrap: "wrap" }}
        >
          <Box display="flex" alignItems="center" gap={1} style={{ minWidth: 0 }}>
            <span
              style={{
                fontSize: "10.5px",
                fontWeight: 700,
                fontFamily: "var(--font-mono, monospace)",
                padding: "1px 6px",
                borderRadius: "999px",
                background: "rgba(14, 165, 233, 0.14)",
                color: "#0ea5e9",
                border: "1px solid rgba(14, 165, 233, 0.35)",
              }}
            >
              {model.index.schema || "IFC4"}
            </span>
            <span
              style={{
                fontSize: "10.5px",
                fontWeight: 600,
                padding: "1px 6px",
                borderRadius: "999px",
                background: allCodesPass ? "rgba(34, 197, 94, 0.14)" : "rgba(239, 68, 68, 0.14)",
                color: allCodesPass ? "#22c55e" : "#ef4444",
                border: `1px solid ${allCodesPass ? "rgba(34, 197, 94, 0.35)" : "rgba(239, 68, 68, 0.35)"}`,
              }}
            >
              {allCodesPass ? "Codes Pass" : "Code Issues"}
            </span>
          </Box>
          {renderTabStrip ? renderTabStrip(tabs, activeTab, setActiveTab) : defaultTabStrip}
        </Box>
      )}

      {/* Main Tab Body */}
      <Box flex={1} display="flex" flexDirection="column" overflow="hidden" style={{ minHeight: 0 }}>
        {/* ── TAB 0: Interactive 3D BIM WebGL Viewport & Parametric Writeback ──────────────── */}
        {activeTab === "3d" && (
          <CadIfcViewer3D
            ifcText={editedCode}
            index={model.index}
            meshes={model.meshes}
            clashes={model.clashes}
            witnesses={model.witnesses}
            isDark={isDark}
            isFullScreen={isFullScreen}
            selectedEntityId={selected3dEntityId}
            onSelectEntity={setSelected3dEntityId}
            onApplySourceEdit={handleApplySourceEdit}
            onAutoRepair={handleAutoRepairModel}
            onInspectProperties={openEntityProperties}
            canUndo={editHistory.length > 0}
            onUndo={handleUndoEdit}
            onResetEdits={handleResetEdits}
            hasUnsavedEdits={editedCode !== ifcSource}
          />
        )}

        {/* ── TAB 1: Interactive 2D SVG Storey Floorplan ───────────────────────────────────── */}
        {activeTab === "floorplan" && (
          <Box flex={1} display="flex" flexDirection="column" overflow="hidden" style={{ minHeight: 0 }}>
            <Box
              px={3}
              py={2}
              display="flex"
              alignItems="center"
              justifyContent="space-between"
              gap={2}
              bg={subtleBg}
              style={{ borderBottom: `1px solid ${borderCol}`, flexWrap: "wrap" }}
            >
              <Box display="flex" alignItems="center" gap={2} style={{ flexWrap: "wrap" }}>
                <label
                  style={{
                    fontSize: "11.5px",
                    color: textMuted,
                    display: "inline-flex",
                    alignItems: "center",
                    gap: "6px",
                  }}
                >
                  Storey:
                  <select
                    aria-label="Select building storey"
                    value={activeSlice?.storeyId ?? ""}
                    onChange={(e) => {
                      setSelectedStoreyId(Number(e.target.value));
                      setFloorplanSelection(null);
                      setZoomScale(1);
                      setPanOffset({ x: 0, y: 0 });
                    }}
                    style={{
                      background: surfaceBg,
                      color: textPrimary,
                      border: `1px solid ${borderCol}`,
                      borderRadius: "6px",
                      padding: "3px 8px",
                      fontSize: "12px",
                    }}
                  >
                    {model.floorplans.map((slice) => (
                      <option key={slice.storeyId} value={slice.storeyId}>
                        {slice.storeyName} ({slice.elevationM.toFixed(2)} m)
                      </option>
                    ))}
                  </select>
                </label>
                {activeSlice && (
                  <span style={{ fontSize: "11px", color: textMuted, fontFamily: "var(--font-mono, monospace)" }}>
                    Cut z={(activeSlice.elevationM + activeSlice.cutHeightM).toFixed(2)}m ·{" "}
                    {activeSlice.segments.length} segs · {activeSlice.spaces.length} spaces
                  </span>
                )}
              </Box>

              <Box display="flex" alignItems="center" gap={2} style={{ flexWrap: "wrap" }}>
                {[
                  { label: "Spaces", active: showSpaces, toggle: () => setShowSpaces((v) => !v) },
                  { label: "Openings", active: showOpenings, toggle: () => setShowOpenings((v) => !v) },
                  { label: "Labels", active: showLabels, toggle: () => setShowLabels((v) => !v) },
                ].map((chip) => (
                  <button
                    key={chip.label}
                    type="button"
                    onClick={chip.toggle}
                    style={{
                      fontSize: "11px",
                      fontWeight: 600,
                      padding: "2px 8px",
                      borderRadius: "999px",
                      cursor: "pointer",
                      background: chip.active ? "rgba(14, 165, 233, 0.16)" : "transparent",
                      color: chip.active ? "#38bdf8" : textMuted,
                      border: `1px solid ${chip.active ? "rgba(14, 165, 233, 0.45)" : borderCol}`,
                    }}
                  >
                    {chip.label}
                  </button>
                ))}
                <Button size="small" onClick={() => setZoomScale((z) => Math.min(8, z * 1.25))}>
                  +
                </Button>
                <Button size="small" onClick={() => setZoomScale((z) => Math.max(0.4, z / 1.25))}>
                  -
                </Button>
                <Button
                  size="small"
                  onClick={() => {
                    setZoomScale(1);
                    setPanOffset({ x: 0, y: 0 });
                  }}
                >
                  Fit
                </Button>
              </Box>
            </Box>

            <Box flex={1} position="relative" overflow="hidden" bg={isDark ? "#090d16" : "#f8fafc"}>
              {!activeSlice || (activeSlice.segments.length === 0 && activeSlice.spaces.length === 0) ? (
                <Box
                  display="flex"
                  flexDirection="column"
                  alignItems="center"
                  justifyContent="center"
                  height="100%"
                  color={textMuted}
                  gap={1}
                  style={{ fontSize: "13px" }}
                >
                  <span>No 2D floorplan geometry intersects this storey cut plane.</span>
                  <span style={{ fontSize: "11.5px" }}>
                    {model.meshes.length} 3D mesh(es) compiled across {model.index.entities.length} IFC entities.
                  </span>
                </Box>
              ) : (
                <svg
                  data-testid="ifc-floorplan-svg"
                  width="100%"
                  height="100%"
                  viewBox={`${sliceBounds.minX} ${-sliceBounds.maxY} ${sliceBounds.width} ${sliceBounds.height}`}
                  preserveAspectRatio="xMidYMid meet"
                  style={{
                    cursor: dragStart ? "grabbing" : "grab",
                    userSelect: "none",
                    display: "block",
                  }}
                  onWheel={(e) => {
                    e.preventDefault();
                    const factor = e.deltaY < 0 ? 1.12 : 1 / 1.12;
                    setZoomScale((z) => Math.min(10, Math.max(0.35, z * factor)));
                  }}
                  onMouseDown={(e) => setDragStart({ x: e.clientX - panOffset.x, y: e.clientY - panOffset.y })}
                  onMouseMove={(e) => {
                    if (!dragStart) return;
                    setPanOffset({ x: e.clientX - dragStart.x, y: e.clientY - dragStart.y });
                  }}
                  onMouseUp={() => setDragStart(null)}
                  onMouseLeave={() => setDragStart(null)}
                >
                  <g
                    transform={`translate(${panOffset.x * (sliceBounds.width / 600)}, ${panOffset.y * (sliceBounds.height / 400)}) scale(${zoomScale})`}
                  >
                    {/* IFCSPACE polygons */}
                    {showSpaces &&
                      activeSlice.spaces.map((space: IfcFloorplanSpace) => {
                        const isSelected =
                          floorplanSelection?.kind === "space" && floorplanSelection.entityId === space.entityId;
                        const pts = space.polygon.map(([x, y]: [number, number]) => `${x},${-y}`).join(" ");
                        const fontSize = Math.max(sliceBounds.width, sliceBounds.height) * 0.024;
                        return (
                          <g
                            key={`space-${space.entityId}`}
                            style={{ cursor: "pointer" }}
                            onClick={(e) => {
                              e.stopPropagation();
                              setFloorplanSelection({
                                kind: "space",
                                entityId: space.entityId,
                                ifcType: "IFCSPACE",
                                name: space.name,
                                detail: `Area ${space.areaM2.toFixed(2)} m²`,
                              });
                            }}
                          >
                            <polygon
                              points={pts}
                              fill={isSelected ? "rgba(56, 189, 248, 0.28)" : "rgba(14, 165, 233, 0.12)"}
                              stroke={isSelected ? "#38bdf8" : "rgba(14, 165, 233, 0.5)"}
                              strokeWidth={sliceBounds.width * 0.0025}
                              strokeDasharray={`${sliceBounds.width * 0.008} ${sliceBounds.width * 0.005}`}
                            />
                            {showLabels && (
                              <text
                                x={space.centroid[0]}
                                y={-space.centroid[1]}
                                textAnchor="middle"
                                dominantBaseline="middle"
                                fill={isDark ? "#bae6fd" : "#0369a1"}
                                fontSize={fontSize}
                                fontWeight={600}
                              >
                                {space.name} ({space.areaM2.toFixed(1)} m²)
                              </text>
                            )}
                          </g>
                        );
                      })}

                    {/* Building & opening segments */}
                    {activeSlice.segments.map((seg: IfcFloorplanSegment, idx: number) => {
                      const upper = seg.ifcType.toUpperCase();
                      if (
                        !showOpenings &&
                        (upper.startsWith("IFCDOOR") || upper.startsWith("IFCWINDOW") || upper.startsWith("IFCOPENING"))
                      ) {
                        return null;
                      }
                      const style = segmentStrokeStyle(seg.ifcType, isDark);
                      const isSelected =
                        floorplanSelection?.kind === "segment" && floorplanSelection.entityId === seg.entityId;
                      const unitStroke = Math.max(sliceBounds.width, sliceBounds.height) * 0.0022;
                      const lenM = Math.hypot(seg.x2 - seg.x1, seg.y2 - seg.y1);
                      return (
                        <line
                          key={`seg-${seg.entityId}-${idx}`}
                          x1={seg.x1}
                          y1={-seg.y1}
                          x2={seg.x2}
                          y2={-seg.y2}
                          stroke={isSelected ? "#f59e0b" : style.color}
                          strokeWidth={(isSelected ? style.width * 1.5 : style.width) * unitStroke}
                          strokeDasharray={style.dash}
                          strokeLinecap="round"
                          style={{ cursor: "pointer" }}
                          onClick={(e) => {
                            e.stopPropagation();
                            setFloorplanSelection({
                              kind: "segment",
                              entityId: seg.entityId,
                              ifcType: seg.ifcType,
                              name: seg.name ?? `#${seg.entityId}`,
                              detail: `Segment length ${lenM.toFixed(2)} m`,
                            });
                          }}
                        />
                      );
                    })}
                  </g>
                </svg>
              )}

              {/* Selection Inspection Pill */}
              {floorplanSelection && (
                <Box
                  position="absolute"
                  bottom="12px"
                  left="12px"
                  p={2}
                  borderRadius="8px"
                  bg={isDark ? "rgba(15, 23, 42, 0.92)" : "rgba(255, 255, 255, 0.95)"}
                  style={{
                    border: `1px solid ${borderCol}`,
                    boxShadow: "0 4px 16px rgba(0,0,0,0.28)",
                    display: "flex",
                    alignItems: "center",
                    gap: "10px",
                    fontSize: "12px",
                  }}
                >
                  <span style={{ fontFamily: "var(--font-mono, monospace)", color: "#38bdf8", fontWeight: 700 }}>
                    #{floorplanSelection.entityId}
                  </span>
                  <span style={{ fontWeight: 700 }}>{floorplanSelection.ifcType}</span>
                  <span>{floorplanSelection.name}</span>
                  <span style={{ color: textMuted }}>{floorplanSelection.detail}</span>
                  <Button size="small" onClick={() => openEntityProperties(floorplanSelection.entityId)}>
                    Inspect Pset/Qto
                  </Button>
                </Box>
              )}
            </Box>
          </Box>
        )}

        {/* ── TAB 2: Spatial Hierarchy & Element Table ─────────────────────────────────────── */}
        {activeTab === "spatial" && (
          <Box flex={1} display="flex" overflow="hidden" style={{ minHeight: 0 }}>
            {/* Spatial Tree Sidebar */}
            <Box
              width="290px"
              minWidth="220px"
              overflow="auto"
              p={2}
              bg={subtleBg}
              style={{ borderRight: `1px solid ${borderCol}` }}
            >
              <Box display="flex" alignItems="center" justifyContent="space-between" mb={2}>
                <Text style={{ fontSize: "11.5px", fontWeight: 700, color: textMuted, textTransform: "uppercase" }}>
                  Spatial Hierarchy
                </Text>
                {selectedSpatialNodeId !== null && (
                  <button
                    type="button"
                    onClick={() => setSelectedSpatialNodeId(null)}
                    style={{
                      background: "none",
                      border: "none",
                      color: "#38bdf8",
                      cursor: "pointer",
                      fontSize: "11px",
                      fontWeight: 600,
                    }}
                  >
                    Clear filter
                  </button>
                )}
              </Box>
              {model.index.spatialTree.length === 0 ? (
                <Text style={{ fontSize: "12px", color: textMuted }}>No spatial hierarchy entities indexed.</Text>
              ) : (
                renderSpatialTreeNodes(model.index.spatialTree)
              )}
            </Box>

            {/* Element Table */}
            <Box flex={1} display="flex" flexDirection="column" overflow="hidden" style={{ minWidth: 0 }}>
              <Box
                px={3}
                py={2}
                display="flex"
                alignItems="center"
                justifyContent="space-between"
                gap={2}
                style={{ borderBottom: `1px solid ${borderCol}` }}
              >
                <Box display="flex" alignItems="center" gap={2} flex={1}>
                  <SearchIcon size={14} />
                  <input
                    type="text"
                    value={elementSearch}
                    onChange={(e) => setElementSearch(e.target.value)}
                    placeholder="Filter elements by #id, IFC type, name, storey, or GlobalId…"
                    style={{
                      width: "100%",
                      background: "transparent",
                      border: "none",
                      outline: "none",
                      color: textPrimary,
                      fontSize: "12px",
                    }}
                  />
                </Box>
                <label
                  style={{
                    display: "inline-flex",
                    alignItems: "center",
                    gap: "6px",
                    fontSize: "11.5px",
                    color: textMuted,
                  }}
                >
                  <input
                    type="checkbox"
                    checked={showOnlyPhysical}
                    onChange={(e) => setShowOnlyPhysical(e.target.checked)}
                  />
                  BIM elements only
                </label>
              </Box>

              <Box flex={1} overflow="auto">
                <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "12px" }}>
                  <thead>
                    <tr
                      style={{
                        position: "sticky",
                        top: 0,
                        background: subtleBg,
                        borderBottom: `1px solid ${borderCol}`,
                        textAlign: "left",
                        color: textMuted,
                      }}
                    >
                      <th style={{ padding: "8px 10px" }}>ID</th>
                      <th style={{ padding: "8px 10px" }}>IFC Class</th>
                      <th style={{ padding: "8px 10px" }}>Name</th>
                      <th style={{ padding: "8px 10px" }}>Storey</th>
                      <th style={{ padding: "8px 10px" }}>Materials</th>
                      <th style={{ padding: "8px 10px", textAlign: "right" }}>Psets / Qtos</th>
                    </tr>
                  </thead>
                  <tbody>
                    {filteredElementRows.map((row) => (
                      <tr
                        key={row.id}
                        onClick={() => openEntityProperties(row.id)}
                        style={{
                          borderBottom: `1px solid ${borderCol}`,
                          cursor: "pointer",
                        }}
                      >
                        <td
                          style={{ padding: "7px 10px", fontFamily: "var(--font-mono, monospace)", color: "#38bdf8" }}
                        >
                          {row.rawId}
                        </td>
                        <td style={{ padding: "7px 10px", fontFamily: "var(--font-mono, monospace)", fontWeight: 600 }}>
                          {row.ifcType}
                        </td>
                        <td style={{ padding: "7px 10px" }}>
                          <div>{row.name}</div>
                          {row.globalId && (
                            <div
                              style={{
                                fontSize: "10.5px",
                                color: textMuted,
                                fontFamily: "var(--font-mono, monospace)",
                              }}
                            >
                              {row.globalId}
                            </div>
                          )}
                        </td>
                        <td style={{ padding: "7px 10px", color: textMuted }}>{row.storeyName}</td>
                        <td style={{ padding: "7px 10px", color: textMuted }}>
                          {row.materials.length > 0 ? row.materials.join(", ") : "—"}
                        </td>
                        <td
                          style={{ padding: "7px 10px", textAlign: "right", fontFamily: "var(--font-mono, monospace)" }}
                        >
                          {row.psetCount} / {row.qtoCount}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </Box>
            </Box>
          </Box>
        )}

        {/* ── TAB 3: Pset_* & Qto_* Property Inspector ────────────────────────────────────── */}
        {activeTab === "properties" && (
          <Box flex={1} display="flex" overflow="hidden" style={{ minHeight: 0 }}>
            <Box
              width="280px"
              minWidth="210px"
              display="flex"
              flexDirection="column"
              bg={subtleBg}
              style={{ borderRight: `1px solid ${borderCol}` }}
            >
              <Box
                px={2}
                py={2}
                display="flex"
                alignItems="center"
                gap={2}
                style={{ borderBottom: `1px solid ${borderCol}` }}
              >
                <SearchIcon size={13} />
                <input
                  type="text"
                  value={propertySearch}
                  onChange={(e) => setPropertySearch(e.target.value)}
                  placeholder="Filter entities with Psets/Qtos…"
                  style={{
                    width: "100%",
                    background: "transparent",
                    border: "none",
                    outline: "none",
                    color: textPrimary,
                    fontSize: "12px",
                  }}
                />
              </Box>
              <Box flex={1} overflow="auto" p={1}>
                {propertyInspectableEntities.length === 0 ? (
                  <Box p={2} style={{ fontSize: "12px", color: textMuted }}>
                    No elements with attached Pset_* or Qto_* sets.
                  </Box>
                ) : (
                  propertyInspectableEntities.map((item) => {
                    const active = item.id === selectedPropertyEntityId;
                    return (
                      <button
                        key={item.id}
                        type="button"
                        onClick={() => setSelectedPropertyEntityId(item.id)}
                        style={{
                          width: "100%",
                          textAlign: "left",
                          padding: "7px 8px",
                          marginBottom: "3px",
                          borderRadius: "6px",
                          cursor: "pointer",
                          background: active ? "rgba(56, 189, 248, 0.14)" : "transparent",
                          border: active ? "1px solid rgba(56, 189, 248, 0.4)" : "1px solid transparent",
                          color: textPrimary,
                          display: "flex",
                          flexDirection: "column",
                          gap: "2px",
                        }}
                      >
                        <div
                          style={{
                            display: "flex",
                            alignItems: "center",
                            justifyContent: "space-between",
                            fontSize: "11px",
                          }}
                        >
                          <span
                            style={{ fontFamily: "var(--font-mono, monospace)", color: "#38bdf8", fontWeight: 700 }}
                          >
                            {item.rawId} · {item.ifcType}
                          </span>
                          <span style={{ color: textMuted }}>
                            {item.psetCount}P/{item.qtoCount}Q
                          </span>
                        </div>
                        <div style={{ fontSize: "12px", fontWeight: 600 }}>{item.name}</div>
                      </button>
                    );
                  })
                )}
              </Box>
            </Box>

            <Box flex={1} overflow="auto" p={3} display="flex" flexDirection="column" gap={3}>
              {!selectedEntityDetails ? (
                <Text style={{ fontSize: "13px", color: textMuted }}>
                  Select an entity to inspect its properties and quantities.
                </Text>
              ) : (
                <>
                  <Box p={3} borderRadius="8px" bg={subtleBg} style={{ border: `1px solid ${borderCol}` }}>
                    <Box display="flex" alignItems="center" justifyContent="space-between" gap={2}>
                      <Box>
                        <div
                          style={{
                            fontSize: "11px",
                            fontFamily: "var(--font-mono, monospace)",
                            color: "#38bdf8",
                            fontWeight: 700,
                          }}
                        >
                          {selectedEntityDetails.entity.rawId} · {selectedEntityDetails.entity.type}
                        </div>
                        <div style={{ fontSize: "15px", fontWeight: 700, marginTop: "2px" }}>
                          {selectedEntityDetails.name}
                        </div>
                        {selectedEntityDetails.globalId && (
                          <div
                            style={{
                              fontSize: "11px",
                              fontFamily: "var(--font-mono, monospace)",
                              color: textMuted,
                              marginTop: "2px",
                            }}
                          >
                            GlobalId: {selectedEntityDetails.globalId}
                          </div>
                        )}
                      </Box>
                      {selectedEntityDetails.materials.length > 0 && (
                        <span
                          style={{
                            fontSize: "11px",
                            padding: "3px 9px",
                            borderRadius: "999px",
                            background: "rgba(168, 85, 247, 0.14)",
                            color: "#c084fc",
                            border: "1px solid rgba(168, 85, 247, 0.35)",
                          }}
                        >
                          Material: {selectedEntityDetails.materials.join(", ")}
                        </span>
                      )}
                    </Box>
                    {selectedEntityDetails.classifications.length > 0 && (
                      <div style={{ marginTop: "8px", fontSize: "11.5px", color: textMuted }}>
                        Classifications:{" "}
                        {selectedEntityDetails.classifications
                          .map(
                            (c) =>
                              `${c.system ? `${c.system}: ` : ""}${c.itemReference}${c.name ? ` (${c.name})` : ""}`,
                          )
                          .join(" · ")}
                      </div>
                    )}
                  </Box>

                  {/* Pset_* Cards */}
                  {selectedEntityDetails.psets.map((pset) => (
                    <Box
                      key={pset.id}
                      borderRadius="8px"
                      style={{ border: `1px solid ${borderCol}`, overflow: "hidden" }}
                    >
                      <Box
                        px={3}
                        py={2}
                        bg={subtleBg}
                        display="flex"
                        alignItems="center"
                        justifyContent="space-between"
                        style={{ borderBottom: `1px solid ${borderCol}` }}
                      >
                        <span style={{ fontWeight: 700, fontSize: "12.5px" }}>{pset.name}</span>
                        <span style={{ fontSize: "11px", fontFamily: "var(--font-mono, monospace)", color: textMuted }}>
                          #{pset.id}
                        </span>
                      </Box>
                      <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "12px" }}>
                        <tbody>
                          {(Object.values(pset.properties) as IfcPropertyValue[]).map((prop) => (
                            <tr key={prop.name} style={{ borderBottom: `1px solid ${borderCol}` }}>
                              <td style={{ padding: "6px 12px", fontWeight: 600, width: "42%" }}>{prop.name}</td>
                              <td style={{ padding: "6px 12px", fontFamily: "var(--font-mono, monospace)" }}>
                                {formatPropertyValue(prop.value)}
                              </td>
                              <td
                                style={{ padding: "6px 12px", color: textMuted, textAlign: "right", fontSize: "11px" }}
                              >
                                {prop.valueType ?? "—"}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </Box>
                  ))}

                  {/* Qto_* Cards */}
                  {selectedEntityDetails.qtos.map((qto) => (
                    <Box
                      key={qto.id}
                      borderRadius="8px"
                      style={{ border: `1px solid ${borderCol}`, overflow: "hidden" }}
                    >
                      <Box
                        px={3}
                        py={2}
                        bg={subtleBg}
                        display="flex"
                        alignItems="center"
                        justifyContent="space-between"
                        style={{ borderBottom: `1px solid ${borderCol}` }}
                      >
                        <span style={{ fontWeight: 700, fontSize: "12.5px" }}>{qto.name}</span>
                        <span style={{ fontSize: "11px", fontFamily: "var(--font-mono, monospace)", color: textMuted }}>
                          #{qto.id}
                        </span>
                      </Box>
                      <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "12px" }}>
                        <tbody>
                          {(Object.values(qto.quantities) as IfcQuantityValue[]).map((qty) => (
                            <tr key={qty.name} style={{ borderBottom: `1px solid ${borderCol}` }}>
                              <td style={{ padding: "6px 12px", fontWeight: 600, width: "42%" }}>{qty.name}</td>
                              <td style={{ padding: "6px 12px", fontFamily: "var(--font-mono, monospace)" }}>
                                {formatPropertyValue(qty.value)}
                                {qty.unit ? ` ${qty.unit}` : ""}
                              </td>
                              <td
                                style={{ padding: "6px 12px", color: textMuted, textAlign: "right", fontSize: "11px" }}
                              >
                                {qty.kind}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </Box>
                  ))}
                </>
              )}
            </Box>
          </Box>
        )}

        {/* ── TAB 4: Compliance (Z3 Verification, Clashes, IDS & Schema Lints) ─────────────── */}
        {activeTab === "compliance" && (
          <Box flex={1} overflow="auto" p={3} display="flex" flexDirection="column" gap={4}>
            {/* Z3 Building-Code Verification Section */}
            <Box>
              <Text style={{ fontSize: "12px", fontWeight: 700, textTransform: "uppercase", color: textMuted }}>
                Formal Building-Code Verification (Z3 / QF_LRA SMT)
              </Text>
              <div
                style={{
                  display: "grid",
                  gridTemplateColumns: "repeat(auto-fit, minmax(240px, 1fr))",
                  gap: "10px",
                  marginTop: "8px",
                }}
              >
                {model.witnesses.map((w) => {
                  const statusColor = w.passed ? "#22c55e" : w.status === "unknown" ? "#f59e0b" : "#ef4444";
                  const statusLabel = w.passed
                    ? "VERIFIED (UNSAT)"
                    : w.status === "unknown"
                      ? "UNKNOWN"
                      : "VIOLATION (SAT)";
                  const solverName = String(w.values["solver"] ?? "analytical-fallback");
                  const isExpanded = expandedWitnessId === w.ruleId;
                  return (
                    <Box
                      key={w.ruleId}
                      p={2}
                      borderRadius="8px"
                      bg={subtleBg}
                      style={{ border: `1px solid ${borderCol}` }}
                    >
                      <Box display="flex" alignItems="center" justifyContent="space-between" gap={2}>
                        <span style={{ fontWeight: 700, fontSize: "12.5px", textTransform: "capitalize" }}>
                          {w.category}
                        </span>
                        <span
                          style={{
                            fontSize: "10px",
                            fontWeight: 700,
                            padding: "2px 7px",
                            borderRadius: "999px",
                            color: statusColor,
                            background: w.passed ? "rgba(34, 197, 94, 0.14)" : "rgba(239, 68, 68, 0.14)",
                            border: `1px solid ${statusColor}`,
                          }}
                        >
                          {statusLabel}
                        </span>
                      </Box>
                      <div
                        style={{
                          fontSize: "11px",
                          fontFamily: "var(--font-mono, monospace)",
                          color: textMuted,
                          marginTop: "3px",
                        }}
                      >
                        {w.ruleId} · {solverName}
                      </div>
                      <div style={{ fontSize: "12px", marginTop: "6px", lineHeight: 1.4 }}>{w.message}</div>
                      {w.smtLib && (
                        <Box mt={2} display="flex" alignItems="center" gap={2}>
                          <button
                            type="button"
                            onClick={() => setExpandedWitnessId(isExpanded ? null : w.ruleId)}
                            style={{
                              background: "none",
                              border: `1px solid ${borderCol}`,
                              borderRadius: "4px",
                              color: textMuted,
                              fontSize: "10.5px",
                              padding: "2px 6px",
                              cursor: "pointer",
                            }}
                          >
                            {isExpanded ? "Hide SMT-LIB" : "Show SMT-LIB"}
                          </button>
                          <button
                            type="button"
                            onClick={() => handleCopyText(w.ruleId, w.smtLib ?? "")}
                            style={{
                              background: "none",
                              border: "none",
                              color: textMuted,
                              fontSize: "10.5px",
                              cursor: "pointer",
                              display: "inline-flex",
                              alignItems: "center",
                              gap: "4px",
                            }}
                          >
                            {copiedKey === w.ruleId ? <CheckIcon size={12} /> : <CopyIcon size={12} />}
                            {copiedKey === w.ruleId ? "Copied" : "Copy"}
                          </button>
                        </Box>
                      )}
                      {isExpanded && w.smtLib && (
                        <pre
                          style={{
                            marginTop: "8px",
                            padding: "8px",
                            borderRadius: "6px",
                            background: surfaceBg,
                            border: `1px solid ${borderCol}`,
                            fontSize: "10.5px",
                            fontFamily: "var(--font-mono, monospace)",
                            overflow: "auto",
                            maxHeight: "140px",
                          }}
                        >
                          {w.smtLib}
                        </pre>
                      )}
                    </Box>
                  );
                })}
              </div>
            </Box>

            {/* 3D Clash & Clearance Cards */}
            <Box>
              <Text style={{ fontSize: "12px", fontWeight: 700, textTransform: "uppercase", color: textMuted }}>
                3D Geometric Clashes & Clearances ({model.clashes.length})
              </Text>
              {model.clashes.length === 0 ? (
                <Box
                  mt={2}
                  p={2}
                  borderRadius="8px"
                  bg="rgba(34, 197, 94, 0.1)"
                  display="flex"
                  alignItems="center"
                  gap={2}
                  style={{ border: "1px solid rgba(34, 197, 94, 0.35)", fontSize: "12px", color: "#22c55e" }}
                >
                  <CheckCircleIcon size={16} />
                  <span>
                    Zero 3D hard clashes or clearance violations detected across {model.meshes.length} meshes.
                  </span>
                </Box>
              ) : (
                <Box mt={2} display="flex" flexDirection="column" gap={2}>
                  {model.clashes.map((clash) => {
                    const isHard = clash.kind === "hard-clash";
                    const accent = isHard ? "#ef4444" : "#f59e0b";
                    return (
                      <Box
                        key={clash.id}
                        p={2}
                        borderRadius="8px"
                        bg={subtleBg}
                        style={{ border: `1px solid ${borderCol}`, borderLeft: `4px solid ${accent}` }}
                      >
                        <Box display="flex" alignItems="center" justifyContent="space-between" gap={2}>
                          <span style={{ fontWeight: 700, fontSize: "12px" }}>
                            #{clash.elementA.id} {clash.elementA.ifcType} ({clash.elementA.name}) ↔ #{clash.elementB.id}{" "}
                            {clash.elementB.ifcType} ({clash.elementB.name})
                          </span>
                          <span
                            style={{
                              fontSize: "10.5px",
                              fontWeight: 700,
                              color: accent,
                              fontFamily: "var(--font-mono, monospace)",
                            }}
                          >
                            {isHard
                              ? `HARD ${(clash.penetrationDepthM * 1000).toFixed(1)} mm`
                              : `CLEARANCE ${(clash.clearanceDistanceM * 1000).toFixed(1)} mm`}
                          </span>
                        </Box>
                        <div style={{ fontSize: "12px", color: textMuted, marginTop: "4px" }}>{clash.message}</div>
                      </Box>
                    );
                  })}
                </Box>
              )}
            </Box>

            {/* IDS & IFC Linter Diagnostics */}
            <Box>
              <Box display="flex" alignItems="center" justifyContent="space-between" gap={2}>
                <Text style={{ fontSize: "12px", fontWeight: 700, textTransform: "uppercase", color: textMuted }}>
                  IFC Schema, BIM & IDS Diagnostics ({filteredDiagnostics.length})
                </Text>
                <Box display="flex" alignItems="center" gap={1}>
                  {(["all", "error", "warning", "info"] as const).map((sev) => (
                    <button
                      key={sev}
                      type="button"
                      onClick={() => setDiagFilter(sev)}
                      style={{
                        fontSize: "10.5px",
                        fontWeight: 600,
                        padding: "2px 8px",
                        borderRadius: "999px",
                        cursor: "pointer",
                        background: diagFilter === sev ? "rgba(56, 189, 248, 0.16)" : "transparent",
                        color: diagFilter === sev ? "#38bdf8" : textMuted,
                        border: `1px solid ${diagFilter === sev ? "rgba(56, 189, 248, 0.4)" : borderCol}`,
                        textTransform: "capitalize",
                      }}
                    >
                      {sev}
                    </button>
                  ))}
                </Box>
              </Box>
              {filteredDiagnostics.length === 0 ? (
                <Box
                  mt={2}
                  p={2}
                  borderRadius="8px"
                  bg="rgba(34, 197, 94, 0.1)"
                  display="flex"
                  alignItems="center"
                  gap={2}
                  style={{ border: "1px solid rgba(34, 197, 94, 0.35)", fontSize: "12px", color: "#22c55e" }}
                >
                  <CheckCircleIcon size={16} />
                  <span>No diagnostics matching filter.</span>
                </Box>
              ) : (
                <Box mt={2} display="flex" flexDirection="column" gap={1}>
                  {filteredDiagnostics.map((d, idx) => {
                    const sevCol =
                      d.severity === "error" ? "#ef4444" : d.severity === "warning" ? "#f59e0b" : "#38bdf8";
                    return (
                      <Box
                        key={`${d.code}-${d.line}-${idx}`}
                        px={2}
                        py={2}
                        borderRadius="6px"
                        bg={subtleBg}
                        style={{
                          border: `1px solid ${borderCol}`,
                          borderLeft: `3px solid ${sevCol}`,
                          fontSize: "12px",
                        }}
                      >
                        <Box display="flex" alignItems="center" justifyContent="space-between" gap={2}>
                          <span style={{ fontFamily: "var(--font-mono, monospace)", fontWeight: 700, color: sevCol }}>
                            [{d.code}] {d.rule}
                          </span>
                          <span
                            style={{ fontFamily: "var(--font-mono, monospace)", fontSize: "11px", color: textMuted }}
                          >
                            L{d.line}:{d.column}
                            {d.entityId !== undefined ? ` · #${d.entityId}` : ""}
                          </span>
                        </Box>
                        <div style={{ marginTop: "3px" }}>{d.message}</div>
                      </Box>
                    );
                  })}
                </Box>
              )}
            </Box>
          </Box>
        )}
      </Box>
    </Box>
  );
};

export default CadIfcViewer;
