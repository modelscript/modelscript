// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/step — Assembly BOM, B-Rep Topology & AP242 PMI/GD&T X6 Diagram Builder.
 */

import { extractStepAssembly } from "./assembly-extractor.js";
import { scanStepEntities, type StepEntity } from "./schema.js";
import { splitStepArgs } from "./step-utils.js";

export interface StepPmiEntry {
  id: string;
  type: string;
  category: "datum" | "datum_system" | "tolerance";
  name: string;
  value?: string | undefined;
  referencedDatums: string[];
  referencedIds: string[];
  targetShapeRef?: string | undefined;
}

export interface StepDiagramPort {
  id: string;
  group: string;
  args: { x: number; y: number; angle: number };
  markup: { tagName: string; selector?: string; attrs?: Record<string, unknown> };
  direction?: "in" | "out" | "inout";
}

export interface StepDiagramNode {
  id: string;
  shape: string;
  x: number;
  y: number;
  width: number;
  height: number;
  angle: number;
  opacity: number;
  zIndex: number;
  autoLayout?: boolean;
  markup: {
    tagName: string;
    selector?: string;
    attrs?: Record<string, unknown>;
    children?: Array<{
      tagName: string;
      selector?: string;
      textContent?: string;
      attrs?: Record<string, unknown>;
    }>;
  };
  ports: {
    groups: Record<string, { position: string; zIndex: number }>;
    items: StepDiagramPort[];
  };
  properties: {
    className: string;
    name: string;
    description: string;
    parameters: Array<{ name: string; value: string; group?: string }>;
  };
  attrs?: Record<string, Record<string, unknown>>;
  data?: Record<string, unknown>;
}

export interface StepDiagramEdge {
  id: string;
  source: {
    cell: string;
    port: string;
    anchor: string;
    connectionPoint: { name: string };
  };
  target: {
    cell: string;
    port: string;
    anchor: string;
    connectionPoint: { name: string };
  };
  zIndex: number;
  router?: string;
  labels?: Array<{
    attrs?: {
      text?: { text?: string; fill?: string; fontSize?: number };
      rect?: Record<string, unknown>;
    };
    position?: number;
  }>;
  data?: Record<string, unknown>;
  attrs: {
    line: {
      stroke: string;
      strokeWidth: number;
      strokeDasharray?: string;
      targetMarker?: { name: string; width?: number; height?: number; fill?: string; stroke?: string };
      "vector-effect": string;
      "pointer-events": string;
    };
  };
}

export interface StepDiagramData {
  className: string;
  coordinateSystem: {
    x: number;
    y: number;
    width: number;
    height: number;
    axesStyle: { visible: boolean };
    boundsStyle: { visible: boolean };
  };
  diagramBackground: null;
  availableViews: Array<{ id: string; label: string; description?: string }>;
  activeView: string;
  nodes: StepDiagramNode[];
  edges: StepDiagramEdge[];
  metadata?: Record<string, unknown>;
}

function unquoteStepString(raw: string | undefined): string {
  if (!raw) return "";
  const trimmed = raw.trim();
  if (trimmed.length >= 2 && trimmed[0] === "'" && trimmed[trimmed.length - 1] === "'") {
    return trimmed.slice(1, -1).replaceAll("''", "'");
  }
  return "";
}

function extractEntityRefs(text: string | undefined): string[] {
  if (!text) return [];
  const refs: string[] = [];
  let inStr = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (ch === "'") {
      if (inStr && text[i + 1] === "'") {
        i++;
        continue;
      }
      inStr = !inStr;
      continue;
    }
    if (!inStr && ch === "#") {
      const start = i;
      let j = i + 1;
      while (j < text.length && text.charCodeAt(j) >= 48 && text.charCodeAt(j) <= 57) j++;
      if (j > start + 1) {
        refs.push(text.slice(start, j));
        i = j - 1;
      }
    }
  }
  return refs;
}

function isToleranceEntityType(type: string): boolean {
  const upper = type.toUpperCase();
  return upper.endsWith("_TOLERANCE") || upper.startsWith("GEOMETRIC_TOLERANCE");
}

function isDatumEntityType(type: string): boolean {
  const upper = type.toUpperCase();
  return (
    upper === "DATUM_FEATURE" ||
    upper === "DATUM" ||
    upper === "DATUM_TARGET" ||
    upper === "PLACED_DATUM_TARGET_FEATURE"
  );
}

function resolveToleranceMagnitude(
  magArg: string | undefined,
  entityById: Map<string, StepEntity>,
): string | undefined {
  if (!magArg) return undefined;
  const trimmed = magArg.trim();
  if (!trimmed || trimmed === "$" || trimmed === "*") return undefined;

  const formatNumeric = (numText: string, unitHint?: string): string => {
    const parsed = Number.parseFloat(numText);
    const valStr = Number.isFinite(parsed) ? String(parsed) : numText;
    return unitHint ? `${valStr} ${unitHint}` : valStr;
  };

  if (trimmed.startsWith("#")) {
    const target = entityById.get(trimmed);
    if (!target) return trimmed;
    const m = /([+-]?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/.exec(target.args.replace(/'[^']*'/g, "''").replace(/#\d+/g, ""));
    let unitHint: string | undefined;
    const subRefs = extractEntityRefs(target.args);
    for (const sr of subRefs) {
      const unitEnt = entityById.get(sr);
      if (!unitEnt) continue;
      const uArgs = unitEnt.args.toUpperCase();
      if (uArgs.includes(".MILLI.") && uArgs.includes(".METRE.")) unitHint = "mm";
      else if (uArgs.includes(".CENTI.") && uArgs.includes(".METRE.")) unitHint = "cm";
      else if (uArgs.includes(".METRE.")) unitHint = "m";
      else if (uArgs.includes("'INCH'")) unitHint = "in";
      else if (uArgs.includes(".RADIAN.")) unitHint = "rad";
      else if (uArgs.includes("'DEGREE'")) unitHint = "deg";
    }
    if (m?.[1]) return formatNumeric(m[1], unitHint);
    return trimmed;
  }

  const numMatch = /([+-]?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/.exec(trimmed);
  if (numMatch?.[1]) return formatNumeric(numMatch[1]);
  return trimmed;
}

/**
 * Extracts AP242 PMI / GD&T entities (`DATUM_FEATURE`, `DATUM`, `DATUM_SYSTEM`, and `*_TOLERANCE`)
 * from ISO 10303-21 STEP clear text.
 */
export function extractStepPmiEntries(stepText: string): StepPmiEntry[] {
  const entities = scanStepEntities(stepText);
  const entityById = new Map<string, StepEntity>();
  for (const ent of entities) {
    entityById.set(ent.id, ent);
  }

  // Pass 1: collect datum labels
  const datumLabels = new Map<string, string>();
  for (const ent of entities) {
    if (isDatumEntityType(ent.type)) {
      const args = splitStepArgs(ent.args);
      // DATUM(name, desc, #of_shape, identification) vs DATUM_FEATURE(name, desc, #of_shape, .T.)
      const ident = ent.type === "DATUM" ? unquoteStepString(args[3]) : "";
      const nameStr = unquoteStepString(args[0]);
      const label = ident || nameStr || `Datum ${ent.id}`;
      datumLabels.set(ent.id, label);
    }
  }

  // Pass 2: collect datum systems and their constituent datum names/IDs
  const datumSystemMap = new Map<string, { name: string; datums: string[]; refIds: string[] }>();
  for (const ent of entities) {
    if (ent.type === "DATUM_SYSTEM" || ent.type === "DATUM_REFERENCE" || ent.type === "DATUM_REFERENCE_COMPARTMENT") {
      const args = splitStepArgs(ent.args);
      const nameStr = unquoteStepString(args[0]) || ent.id;
      const refs = extractEntityRefs(ent.args);
      const resolvedDatums: string[] = [];
      for (const r of refs) {
        const dLabel = datumLabels.get(r);
        if (dLabel) {
          resolvedDatums.push(dLabel);
        } else {
          // Follow one hop through DATUM_REFERENCE / DATUM_REFERENCE_ELEMENT if nested
          const nested = entityById.get(r);
          if (nested) {
            for (const nr of extractEntityRefs(nested.args)) {
              const nl = datumLabels.get(nr);
              if (nl) resolvedDatums.push(nl);
            }
          }
        }
      }
      datumSystemMap.set(ent.id, { name: nameStr, datums: resolvedDatums, refIds: refs });
    }
  }

  const rows: StepPmiEntry[] = [];

  for (const ent of entities) {
    const upperType = ent.type.toUpperCase();
    const args = splitStepArgs(ent.args);
    const refs = extractEntityRefs(ent.args);

    if (isDatumEntityType(upperType)) {
      const label = datumLabels.get(ent.id) ?? ent.id;
      const desc = unquoteStepString(args[1]);
      const targetShapeRef = refs[0];
      rows.push({
        id: ent.id,
        type: upperType,
        category: "datum",
        name: label,
        value: desc || (targetShapeRef ? `Feature ${targetShapeRef}` : undefined),
        referencedDatums: [label],
        referencedIds: refs,
        targetShapeRef,
      });
    } else if (upperType === "DATUM_SYSTEM") {
      const ds = datumSystemMap.get(ent.id);
      const datumNames = ds?.datums.length ? ds.datums : refs;
      rows.push({
        id: ent.id,
        type: upperType,
        category: "datum_system",
        name: ds?.name || ent.id,
        value: datumNames.length > 0 ? `DRF [${datumNames.join(" | ")}]` : undefined,
        referencedDatums: datumNames,
        referencedIds: refs,
      });
    } else if (isToleranceEntityType(upperType)) {
      const tolName = unquoteStepString(args[0]) || upperType.replace(/_TOLERANCE$/, "").replaceAll("_", " ");
      const magnitude = resolveToleranceMagnitude(args[2], entityById);
      const targetShapeRef = args[3]?.trim().startsWith("#") ? args[3]!.trim() : refs[1];

      const refDatums: string[] = [];
      const refDatumIds: string[] = [];
      for (const r of refs) {
        if (datumLabels.has(r)) {
          refDatums.push(datumLabels.get(r)!);
          refDatumIds.push(r);
        } else if (datumSystemMap.has(r)) {
          const ds = datumSystemMap.get(r)!;
          if (ds.datums.length > 0) refDatums.push(...ds.datums);
          else refDatums.push(ds.name);
          refDatumIds.push(r);
        }
      }

      rows.push({
        id: ent.id,
        type: upperType,
        category: "tolerance",
        name: tolName,
        value: magnitude,
        referencedDatums: Array.from(new Set(refDatums)),
        referencedIds: refDatumIds.length > 0 ? refDatumIds : refs,
        targetShapeRef,
      });
    }
  }

  return rows;
}

const BREP_BODY_TYPES = new Set([
  "MANIFOLD_SOLID_BREP",
  "BREP_WITH_VOIDS",
  "FACETED_BREP",
  "SHELL_BASED_SURFACE_MODEL",
  "TESSELLATED_SOLID",
]);

function makeStepNode(opts: {
  id: string;
  title: string;
  stereotype: string;
  subtitle: string;
  x: number;
  y: number;
  width: number;
  height: number;
  stroke: string;
  fill: string;
  headerFill: string;
  badgeColor: string;
  className: string;
  description: string;
  parameters: Array<{ name: string; value: string; group?: string }>;
  data?: Record<string, unknown>;
}): StepDiagramNode {
  const { id, title, stereotype, subtitle, x, y, width, height, stroke, fill, headerFill, badgeColor } = opts;
  const portMarkup = {
    tagName: "circle",
    selector: "portBody",
    attrs: { r: 3.5, fill: stroke, stroke: "#ffffff", "stroke-width": 1.5 },
  };
  const portGroups = {
    top: { position: "top", zIndex: 4 },
    bottom: { position: "bottom", zIndex: 4 },
    left: { position: "left", zIndex: 4 },
    right: { position: "right", zIndex: 4 },
  };
  const truncate = (s: string, max: number) => (s.length > max ? `${s.slice(0, max - 1)}…` : s);

  return {
    id,
    shape: "rect",
    x,
    y,
    width,
    height,
    angle: 0,
    opacity: 1,
    zIndex: 2,
    autoLayout: false,
    markup: {
      tagName: "g",
      children: [
        {
          tagName: "rect",
          selector: "body",
          attrs: {
            width,
            height,
            rx: 8,
            ry: 8,
            fill,
            stroke,
            "stroke-width": 1.75,
          },
        },
        {
          tagName: "rect",
          selector: "header",
          attrs: {
            x: 0,
            y: 0,
            width,
            height: 22,
            rx: 8,
            ry: 8,
            fill: headerFill,
          },
        },
        {
          tagName: "text",
          selector: "stereotype",
          textContent: `«${stereotype}»`,
          attrs: {
            x: width / 2,
            y: 14,
            "text-anchor": "middle",
            fill: badgeColor,
            "font-size": 10,
            "font-weight": 600,
          },
        },
        {
          tagName: "text",
          selector: "label",
          textContent: truncate(title, 26),
          attrs: {
            x: width / 2,
            y: 44,
            "text-anchor": "middle",
            fill: "#0f172a",
            "font-size": 12.5,
            "font-weight": 700,
          },
        },
        {
          tagName: "text",
          selector: "sublabel",
          textContent: truncate(subtitle, 30),
          attrs: {
            x: width / 2,
            y: 62,
            "text-anchor": "middle",
            fill: "#475569",
            "font-size": 10,
          },
        },
      ],
    },
    ports: {
      groups: portGroups,
      items: [
        { id: "in", group: "top", args: { x: width / 2, y: 0, angle: 0 }, markup: portMarkup, direction: "in" },
        {
          id: "out",
          group: "bottom",
          args: { x: width / 2, y: height, angle: 0 },
          markup: portMarkup,
          direction: "out",
        },
        { id: "left", group: "left", args: { x: 0, y: height / 2, angle: 0 }, markup: portMarkup, direction: "inout" },
        {
          id: "right",
          group: "right",
          args: { x: width, y: height / 2, angle: 0 },
          markup: portMarkup,
          direction: "inout",
        },
      ],
    },
    properties: {
      className: opts.className,
      name: title,
      description: opts.description,
      parameters: opts.parameters,
    },
    attrs: {
      body: { fill, stroke, strokeWidth: 1.75, rx: 8, ry: 8 },
      label: { text: title, fill: "#0f172a", fontSize: 12.5, fontWeight: 700 },
    },
    data: opts.data ?? { stereotype, subtitle },
  };
}

function makeStepEdge(opts: {
  id: string;
  sourceCell: string;
  targetCell: string;
  sourcePort?: string;
  targetPort?: string;
  stroke: string;
  dashed?: boolean;
  label?: string;
  data?: Record<string, unknown>;
}): StepDiagramEdge {
  const { id, sourceCell, targetCell, stroke, dashed = false, label, data } = opts;
  const sourcePort = opts.sourcePort ?? "out";
  const targetPort = opts.targetPort ?? "in";

  return {
    id,
    source: {
      cell: sourceCell,
      port: sourcePort,
      anchor: sourcePort === "right" ? "right" : sourcePort === "left" ? "left" : "bottom",
      connectionPoint: { name: "boundary" },
    },
    target: {
      cell: targetCell,
      port: targetPort,
      anchor: targetPort === "left" ? "left" : targetPort === "right" ? "right" : "top",
      connectionPoint: { name: "boundary" },
    },
    zIndex: 1,
    router: "manhattan",
    ...(label
      ? {
          labels: [
            {
              position: 0.5,
              attrs: {
                text: { text: label, fill: "#334155", fontSize: 10 },
                rect: { fill: "#ffffff", stroke: "#cbd5e1", strokeWidth: 0.75, rx: 3, ry: 3 },
              },
            },
          ],
        }
      : {}),
    ...(data ? { data } : {}),
    attrs: {
      line: {
        stroke,
        strokeWidth: 1.75,
        ...(dashed ? { strokeDasharray: "5 3" } : {}),
        targetMarker: { name: "classic", width: 8, height: 6, fill: stroke, stroke },
        "vector-effect": "non-scaling-stroke",
        "pointer-events": "stroke",
      },
    },
  };
}

/**
 * Builds an X6-compatible `DiagramData` graph representing a STEP (ISO 10303-21) document's:
 * - `PRODUCT` / `NEXT_ASSEMBLY_USAGE_OCCURRENCE` Assembly BOM hierarchy
 * - `MANIFOLD_SOLID_BREP` (and other B-Rep solid/shell) topology bodies
 * - AP242 `DATUM_FEATURE` / `DATUM` / `DATUM_SYSTEM` and `*_TOLERANCE` PMI/GD&T relationships
 */
export function buildStepDiagram(stepText: string): StepDiagramData {
  const assembly = extractStepAssembly(stepText);
  const entities = scanStepEntities(stepText);
  const entityById = new Map<string, StepEntity>();
  for (const ent of entities) {
    entityById.set(ent.id, ent);
  }

  // Build entity -> owning PRODUCT map via STEP representation chains
  const entityToProduct = new Map<string, string>();
  for (const partId of assembly.parts.keys()) {
    entityToProduct.set(partId, partId);
  }
  for (let pass = 0; pass < 7; pass++) {
    for (const ent of entities) {
      if (ent.type === "NEXT_ASSEMBLY_USAGE_OCCURRENCE") continue;
      const refs = extractEntityRefs(ent.args);
      let owner = entityToProduct.get(ent.id);
      if (!owner) {
        for (const r of refs) {
          const m = entityToProduct.get(r);
          if (m) {
            owner = m;
            break;
          }
        }
      }
      if (owner) {
        entityToProduct.set(ent.id, owner);
        if (
          ent.type.includes("REPRESENTATION") ||
          ent.type === "PRODUCT_DEFINITION_SHAPE" ||
          ent.type === "SHAPE_ASPECT" ||
          ent.type === "PROPERTY_DEFINITION"
        ) {
          for (const r of refs) {
            if (!entityToProduct.has(r)) entityToProduct.set(r, owner);
          }
        }
      }
    }
  }

  // Determine PRODUCT hierarchy layers from NAUO edges
  const productIds = Array.from(assembly.parts.keys());
  const childrenOf = new Map<string, string[]>();
  const parentsOf = new Map<string, string[]>();
  for (const edge of assembly.edges) {
    if (!assembly.parts.has(edge.parentPartId) || !assembly.parts.has(edge.childPartId)) continue;
    const ch = childrenOf.get(edge.parentPartId) ?? [];
    ch.push(edge.childPartId);
    childrenOf.set(edge.parentPartId, ch);
    const pa = parentsOf.get(edge.childPartId) ?? [];
    pa.push(edge.parentPartId);
    parentsOf.set(edge.childPartId, pa);
  }

  const rootProducts = productIds.filter((pid) => (parentsOf.get(pid)?.length ?? 0) === 0);
  const productDepth = new Map<string, number>();
  const bfsQueue: Array<{ id: string; depth: number }> = (rootProducts.length > 0 ? rootProducts : productIds).map(
    (id) => ({ id, depth: 0 }),
  );
  while (bfsQueue.length > 0) {
    const curr = bfsQueue.shift()!;
    const existing = productDepth.get(curr.id);
    if (existing !== undefined && existing <= curr.depth) continue;
    productDepth.set(curr.id, curr.depth);
    for (const childId of childrenOf.get(curr.id) ?? []) {
      if (curr.depth < 16) bfsQueue.push({ id: childId, depth: curr.depth + 1 });
    }
  }
  for (const pid of productIds) {
    if (!productDepth.has(pid)) productDepth.set(pid, 0);
  }

  const maxProductLayer = productDepth.size > 0 ? Math.max(...productDepth.values()) : -1;

  // Collect B-Rep solid bodies
  const brepBodies: Array<{ id: string; type: string; name: string; faceCount: number; ownerProductId?: string }> = [];
  for (const ent of entities) {
    if (!BREP_BODY_TYPES.has(ent.type)) continue;
    const args = splitStepArgs(ent.args);
    const bodyName = unquoteStepString(args[0]) || `${ent.type} ${ent.id}`;
    const refs = extractEntityRefs(ent.args);
    let faceCount = 0;
    for (const r of refs) {
      const shell = entityById.get(r);
      if (
        shell &&
        (shell.type === "CLOSED_SHELL" || shell.type === "OPEN_SHELL" || shell.type === "ORIENTED_CLOSED_SHELL")
      ) {
        faceCount += extractEntityRefs(shell.args).length;
      }
    }
    const owner = entityToProduct.get(ent.id) ?? (productIds.length === 1 ? productIds[0] : undefined);
    brepBodies.push({
      id: ent.id,
      type: ent.type,
      name: bodyName,
      faceCount,
      ...(owner ? { ownerProductId: owner } : {}),
    });
  }

  // Collect PMI / GD&T entries
  const pmiEntries = extractStepPmiEntries(stepText);
  const datumEntries = pmiEntries.filter((e) => e.category === "datum" || e.category === "datum_system");
  const tolEntries = pmiEntries.filter((e) => e.category === "tolerance");

  // Layout parameters
  const nodeW = 216;
  const nodeH = 78;
  const gapX = 48;
  const gapY = 64;
  const padX = 48;
  const padY = 48;

  const nodes: StepDiagramNode[] = [];
  const edges: StepDiagramEdge[] = [];
  const nodeIdByStepId = new Map<string, string>();
  let maxRight = 800;
  let maxBottom = 500;

  const placeRow = (
    layerIdx: number,
    count: number,
    colIdx: number,
    totalWidthRef: number,
  ): { x: number; y: number } => {
    const rowWidth = count * nodeW + Math.max(0, count - 1) * gapX;
    const offsetX = Math.max(padX, Math.round((totalWidthRef - rowWidth) / 2));
    const x = offsetX + colIdx * (nodeW + gapX);
    const y = padY + layerIdx * (nodeH + gapY);
    maxRight = Math.max(maxRight, x + nodeW + padX);
    maxBottom = Math.max(maxBottom, y + nodeH + padY);
    return { x, y };
  };

  // Group products by depth layer
  const productLayers = new Map<number, string[]>();
  for (const pid of productIds) {
    const depth = productDepth.get(pid) ?? 0;
    const list = productLayers.get(depth) ?? [];
    list.push(pid);
    productLayers.set(depth, list);
  }

  const maxCols = Math.max(
    1,
    ...Array.from(productLayers.values()).map((l) => l.length),
    brepBodies.length,
    datumEntries.length,
    tolEntries.length,
  );
  const canvasSpanW = Math.max(800, padX * 2 + maxCols * nodeW + (maxCols - 1) * gapX);

  // 1. Emit PRODUCT nodes
  for (const [depth, pids] of Array.from(productLayers.entries()).sort((a, b) => a[0] - b[0])) {
    pids.forEach((pid, colIdx) => {
      const part = assembly.parts.get(pid)!;
      const isAssembly = (childrenOf.get(pid)?.length ?? 0) > 0;
      const mass = assembly.massProperties.get(pid);
      const { x, y } = placeRow(depth, pids.length, colIdx, canvasSpanW);
      const nodeId = `product_${pid.replace("#", "")}`;
      nodeIdByStepId.set(pid, nodeId);

      const subtitle = mass ? `${pid} · ${mass.mass.toFixed(3)} kg` : `${pid} · ${isAssembly ? "Assembly" : "Part"}`;
      const params: Array<{ name: string; value: string; group?: string }> = [
        { name: "entityId", value: pid, group: "STEP" },
        { name: "role", value: isAssembly ? "Assembly" : "Component", group: "BOM" },
      ];
      if (mass) {
        params.push({ name: "mass", value: `${mass.mass.toFixed(4)} kg`, group: "Mass Properties" });
        params.push({ name: "volume", value: `${mass.volume.toExponential(3)} m³`, group: "Mass Properties" });
      }

      nodes.push(
        makeStepNode({
          id: nodeId,
          title: part.name || pid,
          stereotype: isAssembly ? "assembly" : "product",
          subtitle,
          x,
          y,
          width: nodeW,
          height: nodeH,
          stroke: isAssembly ? "#2563eb" : "#0d9488",
          fill: isAssembly ? "#eff6ff" : "#f0fdfa",
          headerFill: isAssembly ? "#dbeafe" : "#ccfbf1",
          badgeColor: isAssembly ? "#1d4ed8" : "#0f766e",
          className: "PRODUCT",
          description: `STEP ${isAssembly ? "Assembly" : "Product"} ${part.name} (${pid})`,
          parameters: params,
          data: { stepId: pid, entityType: "PRODUCT", isAssembly },
        }),
      );
    });
  }

  // 2. Emit MANIFOLD_SOLID_BREP / B-Rep topology body nodes
  const brepLayer = maxProductLayer + 1;
  brepBodies.forEach((body, colIdx) => {
    const { x, y } = placeRow(brepLayer, brepBodies.length, colIdx, canvasSpanW);
    const nodeId = `brep_${body.id.replace("#", "")}`;
    nodeIdByStepId.set(body.id, nodeId);

    const subtitle = body.faceCount > 0 ? `${body.id} · ${body.faceCount} faces` : `${body.id} · ${body.type}`;
    nodes.push(
      makeStepNode({
        id: nodeId,
        title: body.name,
        stereotype: "b-rep solid",
        subtitle,
        x,
        y,
        width: nodeW,
        height: nodeH,
        stroke: "#059669",
        fill: "#ecfdf5",
        headerFill: "#d1fae5",
        badgeColor: "#047857",
        className: body.type,
        description: `B-Rep topology solid ${body.name} (${body.id})`,
        parameters: [
          { name: "entityId", value: body.id, group: "B-Rep" },
          { name: "entityType", value: body.type, group: "B-Rep" },
          { name: "faces", value: String(body.faceCount), group: "Topology" },
        ],
        data: { stepId: body.id, entityType: body.type, faceCount: body.faceCount },
      }),
    );

    if (body.ownerProductId) {
      const ownerNodeId = nodeIdByStepId.get(body.ownerProductId);
      if (ownerNodeId) {
        edges.push(
          makeStepEdge({
            id: `edge_brep_${ownerNodeId}_${nodeId}`,
            sourceCell: ownerNodeId,
            targetCell: nodeId,
            stroke: "#059669",
            label: "«shape»",
            data: { kind: "brep_shape" },
          }),
        );
      }
    }
  });

  // 3. Emit PMI Datums & Datum Systems
  let nextLayer = brepLayer + (brepBodies.length > 0 ? 1 : 0);
  datumEntries.forEach((entry, colIdx) => {
    const { x, y } = placeRow(nextLayer, datumEntries.length, colIdx, canvasSpanW);
    const nodeId = `pmi_${entry.id.replace("#", "")}`;
    nodeIdByStepId.set(entry.id, nodeId);

    nodes.push(
      makeStepNode({
        id: nodeId,
        title: entry.category === "datum" ? `Datum ${entry.name}` : entry.name,
        stereotype: entry.category === "datum_system" ? "datum system" : "datum feature",
        subtitle: entry.value ? `${entry.id} · ${entry.value}` : entry.id,
        x,
        y,
        width: nodeW,
        height: nodeH,
        stroke: "#d97706",
        fill: "#fffbeb",
        headerFill: "#fef3c7",
        badgeColor: "#b45309",
        className: entry.type,
        description: `AP242 ${entry.type} ${entry.name} (${entry.id})`,
        parameters: [
          { name: "entityId", value: entry.id, group: "PMI" },
          { name: "type", value: entry.type, group: "PMI" },
          ...(entry.value ? [{ name: "detail", value: entry.value, group: "PMI" }] : []),
        ],
        data: { stepId: entry.id, entityType: entry.type, category: entry.category },
      }),
    );

    // Link Datum System -> constituent Datums or Datum -> owning Product/B-Rep
    const ownerProduct = entityToProduct.get(entry.id);
    if (entry.category === "datum_system") {
      for (const refId of entry.referencedIds) {
        const targetNodeId = nodeIdByStepId.get(refId);
        if (targetNodeId) {
          edges.push(
            makeStepEdge({
              id: `edge_drf_${nodeId}_${targetNodeId}`,
              sourceCell: nodeId,
              targetCell: targetNodeId,
              sourcePort: "left",
              targetPort: "right",
              stroke: "#d97706",
              dashed: true,
              label: "datum",
              data: { kind: "datum_constituent" },
            }),
          );
        }
      }
    } else if (ownerProduct && nodeIdByStepId.has(ownerProduct)) {
      const srcId = nodeIdByStepId.get(ownerProduct)!;
      edges.push(
        makeStepEdge({
          id: `edge_datum_${srcId}_${nodeId}`,
          sourceCell: srcId,
          targetCell: nodeId,
          stroke: "#d97706",
          dashed: true,
          label: "«datum»",
          data: { kind: "datum_binding" },
        }),
      );
    }
  });

  // 4. Emit Geometric Tolerance nodes
  if (datumEntries.length > 0) nextLayer++;
  tolEntries.forEach((entry, colIdx) => {
    const { x, y } = placeRow(nextLayer, tolEntries.length, colIdx, canvasSpanW);
    const nodeId = `tol_${entry.id.replace("#", "")}`;
    nodeIdByStepId.set(entry.id, nodeId);

    const drfStr = entry.referencedDatums.length > 0 ? ` [${entry.referencedDatums.join("|")}]` : "";
    const valStr = entry.value ? `±${entry.value}` : "GD&T";
    nodes.push(
      makeStepNode({
        id: nodeId,
        title: entry.name,
        stereotype: entry.type
          .replace(/_TOLERANCE$/, "")
          .toLowerCase()
          .replaceAll("_", " "),
        subtitle: `${entry.id} · ${valStr}${drfStr}`,
        x,
        y,
        width: nodeW,
        height: nodeH,
        stroke: "#7c3aed",
        fill: "#f5f3ff",
        headerFill: "#ede9fe",
        badgeColor: "#6d28d9",
        className: entry.type,
        description: `AP242 Geometric Tolerance ${entry.type} (${entry.id})`,
        parameters: [
          { name: "entityId", value: entry.id, group: "GD&T" },
          { name: "type", value: entry.type, group: "GD&T" },
          ...(entry.value ? [{ name: "magnitude", value: entry.value, group: "GD&T" }] : []),
          ...(entry.referencedDatums.length > 0
            ? [{ name: "datums", value: entry.referencedDatums.join(" | "), group: "GD&T" }]
            : []),
        ],
        data: { stepId: entry.id, entityType: entry.type, category: "tolerance", value: entry.value },
      }),
    );

    let linkedTol = false;
    for (const refId of entry.referencedIds) {
      const targetNodeId = nodeIdByStepId.get(refId);
      if (targetNodeId && targetNodeId !== nodeId) {
        edges.push(
          makeStepEdge({
            id: `edge_tol_${targetNodeId}_${nodeId}`,
            sourceCell: targetNodeId,
            targetCell: nodeId,
            stroke: "#7c3aed",
            dashed: true,
            label: "«tolerance»",
            data: { kind: "pmi_tolerance" },
          }),
        );
        linkedTol = true;
      }
    }
    if (!linkedTol) {
      const ownerProduct = entityToProduct.get(entry.id) ?? (productIds.length === 1 ? productIds[0] : undefined);
      const ownerNodeId = ownerProduct ? nodeIdByStepId.get(ownerProduct) : undefined;
      if (ownerNodeId) {
        edges.push(
          makeStepEdge({
            id: `edge_tol_owner_${ownerNodeId}_${nodeId}`,
            sourceCell: ownerNodeId,
            targetCell: nodeId,
            stroke: "#7c3aed",
            dashed: true,
            label: "«gdt»",
            data: { kind: "pmi_tolerance" },
          }),
        );
      }
    }
  });

  // 5. Emit NAUO parent -> child assembly hierarchy edges
  assembly.edges.forEach((rel, idx) => {
    const srcNodeId = nodeIdByStepId.get(rel.parentPartId);
    const tgtNodeId = nodeIdByStepId.get(rel.childPartId);
    if (!srcNodeId || !tgtNodeId) return;
    const loc = rel.placement.location;
    const hasOffset = Math.hypot(loc[0], loc[1], loc[2]) > 1e-6;
    const label = hasOffset ? `NAUO (${loc[0].toFixed(2)}, ${loc[1].toFixed(2)}, ${loc[2].toFixed(2)})` : "NAUO";
    edges.push(
      makeStepEdge({
        id: `edge_nauo_${idx + 1}_${srcNodeId}_${tgtNodeId}`,
        sourceCell: srcNodeId,
        targetCell: tgtNodeId,
        stroke: "#2563eb",
        label,
        data: { kind: "nauo", placement: rel.placement },
      }),
    );
  });

  // 6. Emit Kinematic Joint edges if present
  assembly.joints.forEach((joint, idx) => {
    const srcNodeId = nodeIdByStepId.get(joint.partA);
    const tgtNodeId = nodeIdByStepId.get(joint.partB);
    if (!srcNodeId || !tgtNodeId) return;
    edges.push(
      makeStepEdge({
        id: `edge_joint_${idx + 1}_${srcNodeId}_${tgtNodeId}`,
        sourceCell: srcNodeId,
        targetCell: tgtNodeId,
        sourcePort: "right",
        targetPort: "left",
        stroke: "#ea580c",
        dashed: true,
        label: `«${joint.type} joint»`,
        data: { kind: "kinematic_joint", joint },
      }),
    );
  });

  const firstRootId = rootProducts[0] ?? productIds[0];
  const className = (firstRootId ? assembly.parts.get(firstRootId)?.name : undefined) || "STEP_Assembly";

  return {
    className,
    coordinateSystem: {
      x: 0,
      y: 0,
      width: Math.max(800, maxRight),
      height: Math.max(500, maxBottom),
      axesStyle: { visible: false },
      boundsStyle: { visible: false },
    },
    diagramBackground: null,
    availableViews: [
      {
        id: "All",
        label: "Assembly BOM & B-Rep Topology",
        description: "STEP AP203/AP214/AP242 product hierarchy, B-Rep solid bodies, and GD&T PMI datums/tolerances",
      },
    ],
    activeView: "All",
    nodes,
    edges,
    metadata: {
      productCount: productIds.length,
      assemblyEdgeCount: assembly.edges.length,
      brepBodyCount: brepBodies.length,
      pmiCount: pmiEntries.length,
    },
  };
}
