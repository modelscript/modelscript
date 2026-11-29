// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/usd — OpenUSD Scene Graph & Composition Arc X6 Diagram Builder.
 *
 * Converts an OpenUSD (.usda) stage into AntV X6 `DiagramData` visualizing:
 * - Prim scene hierarchy (`def`, `over`, `class`, `Xform`, geometry, shaders)
 * - UsdPhysics joint relationships (`physics:body0` -> `physics:body1`)
 * - UsdShade `material:binding` and `outputs:surface.connect` bindings
 * - LIVRPS composition arcs (`subLayers`, `references`, `payload`, `variantSets`, `inherits`, `specializes`)
 */

import { parseUsd } from "./parser/index.js";
import type { UsdPrim, UsdStage } from "./types.js";

export type UsdDiagramNodeCategory =
  | "stage"
  | "xform"
  | "geometry"
  | "rigidBody"
  | "joint"
  | "material"
  | "shader"
  | "instancer"
  | "override"
  | "class"
  | "composition"
  | "variantSet";

export type UsdDiagramEdgeKind =
  | "hierarchy"
  | "physics-joint"
  | "material-binding"
  | "shader-surface"
  | "prototype"
  | "subLayer"
  | "references"
  | "payload"
  | "variantSet"
  | "inherits"
  | "specializes";

export interface UsdDiagramNode {
  id: string;
  shape: "rect";
  x: number;
  y: number;
  width: number;
  height: number;
  position: { x: number; y: number };
  size: { width: number; height: number };
  label: string;
  attrs: {
    body: {
      fill: string;
      stroke: string;
      strokeWidth: number;
      rx: number;
      ry: number;
      strokeDasharray?: string | undefined;
    };
    label: {
      text: string;
      fill: string;
      fontSize: number;
      fontWeight?: number | string | undefined;
    };
  };
  data: {
    category: UsdDiagramNodeCategory;
    path: string;
    name: string;
    typeName: string;
    specifier?: string | undefined;
    kind?: string | undefined;
    apiSchemas?: string[] | undefined;
    mass?: number | undefined;
    axis?: string | undefined;
    variantSets?: string[] | undefined;
    variantSelections?: Record<string, string> | undefined;
    target?: string | undefined;
  };
}

export interface UsdDiagramEdge {
  id: string;
  shape: "edge";
  source: string;
  target: string;
  labels?: Array<{
    attrs: {
      label: { text: string; fill: string; fontSize: number };
      rect?: { fill: string; stroke: string; strokeWidth: number; rx: number; ry: number } | undefined;
    };
  }>;
  attrs: {
    line: {
      stroke: string;
      strokeWidth: number;
      strokeDasharray?: string | undefined;
      targetMarker: { name: string; size: number };
    };
  };
  data: {
    kind: UsdDiagramEdgeKind;
    label: string;
    jointPath?: string | undefined;
    jointType?: string | undefined;
    axis?: string | undefined;
    lowerLimit?: number | undefined;
    upperLimit?: number | undefined;
  };
}

export interface UsdDiagramData {
  className: string;
  coordinateSystem: null;
  diagramBackground: null;
  nodes: UsdDiagramNode[];
  edges: UsdDiagramEdge[];
  metadata?: Record<string, unknown> | undefined;
}

const GEOMETRY_TYPES = new Set(["Mesh", "Cube", "Sphere", "Cylinder", "Cone", "Capsule", "Plane"]);

const CATEGORY_STYLES: Record<
  UsdDiagramNodeCategory,
  { fill: string; stroke: string; text: string; dashed?: boolean }
> = {
  stage: { fill: "#0f172a", stroke: "#94a3b8", text: "#f8fafc" },
  xform: { fill: "#1e293b", stroke: "#6366f1", text: "#e2e8f0" },
  geometry: { fill: "#0c4a6e", stroke: "#38bdf8", text: "#e0f2fe" },
  rigidBody: { fill: "#064e3b", stroke: "#10b981", text: "#d1fae5" },
  joint: { fill: "#451a03", stroke: "#f59e0b", text: "#fef3c7" },
  material: { fill: "#3b0764", stroke: "#c084fc", text: "#f3e8ff" },
  shader: { fill: "#581c87", stroke: "#e879f9", text: "#fae8ff" },
  instancer: { fill: "#164e63", stroke: "#22d3ee", text: "#cffafe" },
  override: { fill: "#1e293b", stroke: "#94a3b8", text: "#cbd5e1", dashed: true },
  class: { fill: "#312e81", stroke: "#818cf8", text: "#e0e7ff", dashed: true },
  composition: { fill: "#1f2937", stroke: "#f43f5e", text: "#ffe4e6", dashed: true },
  variantSet: { fill: "#134e4a", stroke: "#14b8a6", text: "#ccfbf1", dashed: true },
};

const EDGE_STYLES: Record<UsdDiagramEdgeKind, { stroke: string; width: number; dash?: string }> = {
  hierarchy: { stroke: "#64748b", width: 1.5 },
  "physics-joint": { stroke: "#f59e0b", width: 2.5 },
  "material-binding": { stroke: "#c084fc", width: 1.8, dash: "5,3" },
  "shader-surface": { stroke: "#e879f9", width: 1.5, dash: "3,3" },
  prototype: { stroke: "#22d3ee", width: 1.8, dash: "4,3" },
  subLayer: { stroke: "#06b6d4", width: 1.8, dash: "6,4" },
  references: { stroke: "#f43f5e", width: 2.0, dash: "6,3" },
  payload: { stroke: "#fb923c", width: 2.0, dash: "8,4" },
  variantSet: { stroke: "#14b8a6", width: 1.8, dash: "4,3" },
  inherits: { stroke: "#8b5cf6", width: 2.0, dash: "5,3" },
  specializes: { stroke: "#818cf8", width: 1.6, dash: "2,3" },
};

function classifyPrim(prim: UsdPrim): UsdDiagramNodeCategory {
  if (prim.specifier === "class") return "class";
  if (prim.specifier === "over") return "override";
  if (prim.typeName.startsWith("Physics") && prim.typeName.includes("Joint")) return "joint";
  if (prim.apiSchemas.includes("PhysicsRigidBodyAPI") || prim.typeName === "PhysicsRigidBody") return "rigidBody";
  if (prim.typeName === "Material") return "material";
  if (prim.typeName === "Shader") return "shader";
  if (prim.typeName === "PointInstancer") return "instancer";
  if (GEOMETRY_TYPES.has(prim.typeName)) return "geometry";
  return "xform";
}

function makeNode(
  id: string,
  label: string,
  category: UsdDiagramNodeCategory,
  x: number,
  y: number,
  data: UsdDiagramNode["data"],
  width = 190,
  height = 56,
): UsdDiagramNode {
  const st = CATEGORY_STYLES[category];
  return {
    id,
    shape: "rect",
    x,
    y,
    width,
    height,
    position: { x, y },
    size: { width, height },
    label,
    attrs: {
      body: {
        fill: st.fill,
        stroke: st.stroke,
        strokeWidth: 1.8,
        rx: 6,
        ry: 6,
        ...(st.dashed ? { strokeDasharray: "5,3" } : {}),
      },
      label: {
        text: label,
        fill: st.text,
        fontSize: 12,
        fontWeight: 600,
      },
    },
    data,
  };
}

function makeEdge(
  id: string,
  source: string,
  target: string,
  kind: UsdDiagramEdgeKind,
  label: string,
  extraData?: Partial<UsdDiagramEdge["data"]>,
): UsdDiagramEdge {
  const st = EDGE_STYLES[kind];
  return {
    id,
    shape: "edge",
    source,
    target,
    ...(label
      ? {
          labels: [
            {
              attrs: {
                label: { text: label, fill: "#e2e8f0", fontSize: 10 },
                rect: { fill: "#0f172a", stroke: st.stroke, strokeWidth: 1, rx: 3, ry: 3 },
              },
            },
          ],
        }
      : {}),
    attrs: {
      line: {
        stroke: st.stroke,
        strokeWidth: st.width,
        ...(st.dash ? { strokeDasharray: st.dash } : {}),
        targetMarker: { name: "classic", size: 6 },
      },
    },
    data: {
      kind,
      label,
      ...extraData,
    },
  };
}

function stripPropSuffix(path: string): string {
  const clean = path.replace(/[<>]/g, "").trim();
  const dotIdx = clean.indexOf(".");
  return dotIdx >= 0 ? clean.slice(0, dotIdx) : clean;
}

/**
 * Builds AntV X6 `DiagramData` for an OpenUSD (.usda) scene graph, UsdPhysics
 * joint topology, UsdShade material bindings, and LIVRPS composition arcs.
 */
export function buildUsdDiagram(input: string | UsdStage): UsdDiagramData {
  let stage: UsdStage;
  if (typeof input === "string") {
    if (!input.trim()) {
      return {
        className: "UsdStage",
        coordinateSystem: null,
        diagramBackground: null,
        nodes: [],
        edges: [],
      };
    }
    stage = parseUsd(input);
  } else {
    stage = input;
  }

  const className = stage.metadata.defaultPrim ?? stage.rootPrims[0]?.name ?? "UsdStage";
  const nodes: UsdDiagramNode[] = [];
  const edges: UsdDiagramEdge[] = [];
  const nodeIds = new Set<string>();
  const edgeIds = new Set<string>();

  const addNodeOnce = (node: UsdDiagramNode): void => {
    if (!nodeIds.has(node.id)) {
      nodeIds.add(node.id);
      nodes.push(node);
    }
  };

  const addEdgeOnce = (edge: UsdDiagramEdge): void => {
    if (!edgeIds.has(edge.id)) {
      edgeIds.add(edge.id);
      edges.push(edge);
    }
  };

  // Layout bookkeeping by depth
  const depthCounts = new Map<number, number>();
  const nextPos = (depth: number): { x: number; y: number } => {
    const col = depthCounts.get(depth) ?? 0;
    depthCounts.set(depth, col + 1);
    return { x: 80 + col * 240, y: 80 + depth * 120 };
  };

  // Optional Stage root node when subLayers are present
  const subLayers = stage.metadata.subLayers ?? [];
  let stageNodeId: string | null = null;
  if (subLayers.length > 0) {
    stageNodeId = "__stage__";
    const pos = nextPos(0);
    addNodeOnce(
      makeNode(stageNodeId, `Stage: ${className}`, "stage", pos.x, pos.y, {
        category: "stage",
        path: "/",
        name: className,
        typeName: "Stage",
      }),
    );
  }

  const allPrims: UsdPrim[] = [];

  // 1. Traverse prim hierarchy & create prim nodes + parent-child edges
  const baseDepth = stageNodeId ? 1 : 0;
  function visitPrim(prim: UsdPrim, depth: number, parentNodeId: string | null): void {
    allPrims.push(prim);
    const category = classifyPrim(prim);
    const { x, y } = nextPos(depth);

    const massAttr = prim.attributes.get("physics:mass");
    const mass = typeof massAttr?.value === "number" ? massAttr.value : undefined;
    const axisAttr = prim.attributes.get("physics:axis");
    const axis = typeof axisAttr?.value === "string" ? axisAttr.value.replace(/['"]/g, "") : undefined;

    const badge = prim.typeName || prim.specifier;
    const subtitle =
      mass !== undefined ? ` (${mass} kg)` : prim.apiSchemas.length > 0 ? ` [${prim.apiSchemas[0]}]` : "";
    const label = `${prim.name}\n«${badge}»${subtitle}`;

    addNodeOnce(
      makeNode(prim.path, label, category, x, y, {
        category,
        path: prim.path,
        name: prim.name,
        typeName: prim.typeName,
        specifier: prim.specifier,
        kind: prim.kind,
        apiSchemas: prim.apiSchemas.length > 0 ? [...prim.apiSchemas] : undefined,
        mass,
        axis,
        variantSets: prim.variantSets,
        variantSelections: prim.variantSelections,
      }),
    );

    if (parentNodeId) {
      addEdgeOnce(makeEdge(`hier:${parentNodeId}->${prim.path}`, parentNodeId, prim.path, "hierarchy", ""));
    }

    for (const child of prim.children.values()) {
      visitPrim(child, depth + 1, prim.path);
    }
  }

  for (const root of stage.rootPrims) {
    visitPrim(root, baseDepth, stageNodeId);
  }

  // Helper to allocate external composition target nodes cleanly along the right margin
  let maxDepth = 0;
  let maxCols = 0;
  for (const [d, c] of depthCounts.entries()) {
    if (d > maxDepth) maxDepth = d;
    if (c > maxCols) maxCols = c;
  }
  const compX = 120 + Math.max(1, maxCols) * 240;
  let compRow = 0;
  const ensureExternalNode = (
    id: string,
    label: string,
    category: UsdDiagramNodeCategory,
    typeName: string,
    target: string,
  ): string => {
    if (!nodeIds.has(id)) {
      const y = 80 + compRow * 100;
      compRow++;
      addNodeOnce(
        makeNode(
          id,
          label,
          category,
          compX,
          y,
          {
            category,
            path: id,
            name: label,
            typeName,
            target,
          },
          210,
          52,
        ),
      );
    }
    return id;
  };

  // 2. Stage subLayers composition arcs
  for (const layer of subLayers) {
    const cleanLayer = layer.replace(/^@|@$/g, "");
    const targetId = ensureExternalNode(
      `sublayer:${cleanLayer}`,
      `${cleanLayer}\n«subLayer»`,
      "composition",
      "subLayer",
      layer,
    );
    const srcId = stageNodeId ?? stage.rootPrims[0]?.path;
    if (srcId) {
      addEdgeOnce(makeEdge(`sublayer:${srcId}->${targetId}`, srcId, targetId, "subLayer", "subLayers"));
    }
  }

  // 3. Emit semantic relationship edges (UsdPhysics joints, material:binding, prototypes, composition arcs)
  let jointCount = 0;
  let compositionArcCount = subLayers.length;

  for (const prim of allPrims) {
    // 3a. UsdPhysics joints: physics:body0 -> physics:body1
    if (prim.typeName.startsWith("Physics") && prim.typeName.includes("Joint")) {
      jointCount++;
      const body0 = prim.relationships.get("physics:body0")?.targets[0];
      const body1 = prim.relationships.get("physics:body1")?.targets[0];
      const axisAttr = prim.attributes.get("physics:axis");
      const axis = typeof axisAttr?.value === "string" ? axisAttr.value.replace(/['"]/g, "") : undefined;
      const lowerAttr = prim.attributes.get("physics:lowerLimit");
      const upperAttr = prim.attributes.get("physics:upperLimit");
      const lowerLimit = typeof lowerAttr?.value === "number" ? lowerAttr.value : undefined;
      const upperLimit = typeof upperAttr?.value === "number" ? upperAttr.value : undefined;

      const shortType = prim.typeName.replace(/^Physics/, "").replace(/Joint$/, "") || "Joint";
      const edgeLabel = axis ? `${prim.name} (${shortType} ${axis})` : `${prim.name} (${shortType})`;

      if (body0 && body1) {
        const src = nodeIds.has(body0)
          ? body0
          : ensureExternalNode(body0, `${body0}\n«Body»`, "rigidBody", "Xform", body0);
        const dst = nodeIds.has(body1)
          ? body1
          : ensureExternalNode(body1, `${body1}\n«Body»`, "rigidBody", "Xform", body1);
        addEdgeOnce(
          makeEdge(`joint:${prim.path}:${src}->${dst}`, src, dst, "physics-joint", edgeLabel, {
            jointPath: prim.path,
            jointType: shortType.toLowerCase(),
            axis,
            lowerLimit,
            upperLimit,
          }),
        );
      } else if (body0 && nodeIds.has(body0)) {
        addEdgeOnce(
          makeEdge(`joint:${prim.path}->${body0}`, prim.path, body0, "physics-joint", `${edgeLabel} [body0]`, {
            jointPath: prim.path,
            jointType: shortType.toLowerCase(),
            axis,
          }),
        );
      } else if (body1 && nodeIds.has(body1)) {
        addEdgeOnce(
          makeEdge(`joint:${prim.path}->${body1}`, prim.path, body1, "physics-joint", `${edgeLabel} [body1]`, {
            jointPath: prim.path,
            jointType: shortType.toLowerCase(),
            axis,
          }),
        );
      }
    }

    // 3b. material:binding edges
    for (const relName of ["material:binding", "material:binding:preview", "material:binding:full"]) {
      const matRel = prim.relationships.get(relName);
      if (matRel) {
        for (const rawTarget of matRel.targets) {
          const targetPath = stripPropSuffix(rawTarget);
          if (!targetPath) continue;
          const targetId = nodeIds.has(targetPath)
            ? targetPath
            : ensureExternalNode(targetPath, `${targetPath}\n«Material»`, "material", "Material", targetPath);
          addEdgeOnce(
            makeEdge(`mat:${prim.path}->${targetId}`, prim.path, targetId, "material-binding", "material:binding"),
          );
        }
      }
    }

    // 3c. Material -> Shader outputs:surface.connect
    const surfaceConnect =
      prim.attributes.get("outputs:surface.connect") ?? prim.attributes.get("outputs:usd:surface.connect");
    if (surfaceConnect && typeof surfaceConnect.value === "string") {
      const shaderPath = stripPropSuffix(surfaceConnect.value);
      if (shaderPath && nodeIds.has(shaderPath)) {
        addEdgeOnce(
          makeEdge(`surf:${prim.path}->${shaderPath}`, prim.path, shaderPath, "shader-surface", "outputs:surface"),
        );
      }
    }

    // 3d. PointInstancer prototypes
    const protoRel = prim.relationships.get("prototypes");
    if (protoRel) {
      for (const rawTarget of protoRel.targets) {
        const targetPath = stripPropSuffix(rawTarget);
        if (targetPath && nodeIds.has(targetPath)) {
          addEdgeOnce(makeEdge(`proto:${prim.path}->${targetPath}`, prim.path, targetPath, "prototype", "prototype"));
        }
      }
    }

    // 3e. Composition arcs: references, payload, inherits, specializes, variantSets
    if (prim.references) {
      for (const ref of prim.references) {
        compositionArcCount++;
        const cleanRef = ref.replace(/[<>]/g, "");
        const targetId = nodeIds.has(cleanRef)
          ? cleanRef
          : ensureExternalNode(`ref:${cleanRef}`, `${cleanRef}\n«reference»`, "composition", "reference", ref);
        addEdgeOnce(makeEdge(`ref:${prim.path}->${targetId}`, prim.path, targetId, "references", "references"));
      }
    }

    if (prim.payload) {
      for (const pl of prim.payload) {
        compositionArcCount++;
        const cleanPl = pl.replace(/[<>]/g, "");
        const targetId = nodeIds.has(cleanPl)
          ? cleanPl
          : ensureExternalNode(`payload:${cleanPl}`, `${cleanPl}\n«payload»`, "composition", "payload", pl);
        addEdgeOnce(makeEdge(`payload:${prim.path}->${targetId}`, prim.path, targetId, "payload", "payload"));
      }
    }

    if (prim.inherits) {
      for (const inh of prim.inherits) {
        compositionArcCount++;
        const cleanInh = stripPropSuffix(inh);
        const targetId = nodeIds.has(cleanInh)
          ? cleanInh
          : ensureExternalNode(`inherits:${cleanInh}`, `${cleanInh}\n«class»`, "class", "inherits", inh);
        addEdgeOnce(makeEdge(`inherits:${prim.path}->${targetId}`, prim.path, targetId, "inherits", "inherits"));
      }
    }

    if (prim.specializes) {
      for (const spec of prim.specializes) {
        compositionArcCount++;
        const cleanSpec = stripPropSuffix(spec);
        const targetId = nodeIds.has(cleanSpec)
          ? cleanSpec
          : ensureExternalNode(`specializes:${cleanSpec}`, `${cleanSpec}\n«specializes»`, "class", "specializes", spec);
        addEdgeOnce(
          makeEdge(`specializes:${prim.path}->${targetId}`, prim.path, targetId, "specializes", "specializes"),
        );
      }
    }

    const vSetNames = new Set<string>([
      ...(prim.variantSets ?? []),
      ...(prim.variantBlocks ? Array.from(prim.variantBlocks.keys()) : []),
      ...(prim.variantSelections ? Object.keys(prim.variantSelections) : []),
    ]);
    for (const setName of vSetNames) {
      compositionArcCount++;
      const selected = prim.variantSelections?.[setName];
      const branches = prim.variantBlocks?.get(setName);
      const branchNames = branches ? Array.from(branches.keys()) : [];
      const detail = selected ? `= "${selected}"` : branchNames.length > 0 ? `[${branchNames.join("|")}]` : "";
      const vNodeId = `variantSet:${prim.path}:${setName}`;
      ensureExternalNode(vNodeId, `${setName} ${detail}\n«variantSet»`.trim(), "variantSet", "variantSet", setName);
      addEdgeOnce(
        makeEdge(`variantSet:${prim.path}->${vNodeId}`, prim.path, vNodeId, "variantSet", `variantSet: ${setName}`),
      );
    }
  }

  return {
    className,
    coordinateSystem: null,
    diagramBackground: null,
    nodes,
    edges,
    metadata: {
      defaultPrim: stage.metadata.defaultPrim,
      upAxis: stage.metadata.upAxis,
      metersPerUnit: stage.metadata.metersPerUnit,
      primCount: allPrims.length,
      jointCount,
      compositionArcCount,
    },
  };
}
