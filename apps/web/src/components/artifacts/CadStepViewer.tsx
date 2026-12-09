// SPDX-License-Identifier: AGPL-3.0-or-later
import { extractStepGdtOverlay, type GdtOverlayPayload, type Verification3DOverlayPayload } from "@modelscript/cad";
import { CadMeasureOverlay, type CadMeasurePoint } from "@modelscript/cad-viewer";
import {
  createDefaultAssemblyVisibility,
  inferSubsystemsFromPartNames,
  resolvePartPresentation,
  type AssemblyVisibilityState,
} from "@modelscript/cad-viewer/assembly-visibility";
import { AssemblyInspectorPanel } from "@modelscript/cad-viewer/AssemblyInspectorPanel";
import type { CadComponent } from "@modelscript/cad-viewer/CadViewer";
import {
  CadEdgeOverlay,
  ensureGeometryBrushedUvs,
  Gdt3dOverlay,
  HeroStudioEnvironment,
  resolveHeroAlloyConfig,
  SplitSectionGeometryPasses,
  StencilSectionCapQuad,
  StudioSsaoPass,
} from "@modelscript/cad-viewer/HeroCadMaterials.js";
import Box from "@modelscript/editor/internal/Box";
import Spinner from "@modelscript/editor/internal/Spinner";
import { getCadComponents } from "@modelscript/editor/workbench/util/lsp-bridge";
import { isStepNcContent, tessellateStepWithOcct } from "@modelscript/step";
import { CheckIcon, CopyIcon } from "@primer/octicons-react";
import { Button, Text } from "@primer/react";
import { ContactShadows, Html, useProgress } from "@react-three/drei";
import { Canvas, useFrame, useThree } from "@react-three/fiber";
import DOMPurify from "dompurify";
import React, { Suspense, useEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import * as THREE from "three";
import type { OrbitControls as OrbitControlsImpl } from "three-stdlib";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import { convertCadGeometry } from "../../api";
import { useTheme } from "../../theme";
import { buildEditorUrlForArtifact } from "../../util/editor-routing";
import { DraftingTriangleIcon } from "../icons";
import { useToast } from "../ToastContext";
import AutoThumbnailCapture from "./AutoThumbnailCapture";
import { adaptSvgMarkupForTheme } from "./PolyglotArtifactViewer";
import { registerArtifactRotundaGeometry } from "./RotundaGeometryBridge";
import SafeOrbitControls from "./SafeOrbitControls";
import type { SpatialPin } from "./spatial-pin";
import ViewportCameraControls, { type CameraPreset, type ClipAxis, type RenderMode } from "./ViewportCameraControls";
import { XrSceneBridge, XrViewportOverlay } from "./XrViewportOverlay";

const GCodeViewer = React.lazy(() => import("./GCodeViewer"));

export interface CadStepViewConfig {
  id?: string | number | undefined;
  artifactId?: string | number | undefined;
  dialect?: string | undefined;
  url?: string | undefined;
  stepUrl?: string | undefined;
  fileUrl?: string | undefined;
  downloadUrl?: string | undefined;
  path?: string | undefined;
  meshUrl?: string | undefined;
  uri?: string | undefined;
  title?: string | undefined;
  modelName?: string | undefined;
  code?: string | undefined;
  stepCode?: string | undefined;
  stepSource?: string | undefined;
  source?: string | undefined;
  content?: string | undefined;
  expressSvg?: string | undefined;
  gdtOverlay?: unknown;
  verificationOverlay?: Verification3DOverlayPayload | undefined;
  meshes?: RawStepMeshData[] | undefined;
  thumbnailUrl?: string | undefined;
  thumbnail_url?: string | undefined;
  standalone?: boolean | undefined;
  [key: string]: unknown;
}

interface CadStepViewerProps {
  artifactId?: number | undefined;
  viewConfig?: CadStepViewConfig | null | undefined;
  dialect?: string | undefined;
  isFullScreen?: boolean | undefined;
  onPinCreated?: ((pin: SpatialPin) => void) | undefined;
  verificationOverlay?: Verification3DOverlayPayload | undefined;
}

export type StepViewTab = "3d" | "diagram" | "code";

interface StepEntityNode {
  id: string;
  entityType: string;
  label: string;
  refs: string[];
  tier: 0 | 1 | 2;
}

const CORE_STEP_ENTITY_TYPES = [
  "PRODUCT",
  "NEXT_ASSEMBLY_USAGE_OCCURRENCE",
  "ADVANCED_BREP_SHAPE_REPRESENTATION",
  "MANIFOLD_SOLID_BREP",
  "AXIS2_PLACEMENT_3D",
] as const;

function escapeXml(str: string): string {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function getEntityTier(entityType: string): 0 | 1 | 2 {
  if (
    entityType === "PRODUCT" ||
    entityType === "NEXT_ASSEMBLY_USAGE_OCCURRENCE" ||
    entityType.startsWith("PRODUCT_")
  ) {
    return 0;
  }
  if (entityType === "ADVANCED_BREP_SHAPE_REPRESENTATION" || entityType.includes("REPRESENTATION")) {
    return 1;
  }
  return 2;
}

function parseStepExpressDiagram(stepText: string): {
  svg: string;
  entityCounts: Record<string, number>;
  totalEntities: number;
} {
  const entityCounts: Record<string, number> = {
    PRODUCT: 0,
    NEXT_ASSEMBLY_USAGE_OCCURRENCE: 0,
    ADVANCED_BREP_SHAPE_REPRESENTATION: 0,
    MANIFOLD_SOLID_BREP: 0,
    AXIS2_PLACEMENT_3D: 0,
  };

  const allParsedEntities = new Map<string, StepEntityNode>();
  const allNodes: StepEntityNode[] = [];
  const otherNodes: StepEntityNode[] = [];
  const stmtRegex = /(#[0-9]+)\s*=\s*([A-Z][A-Z0-9_]*)\s*\(([^;]*)\)\s*;/g;
  let match: RegExpExecArray | null;
  let totalEntities = 0;

  while ((match = stmtRegex.exec(stepText)) !== null) {
    totalEntities++;
    const id = match[1]!;
    const entityType = match[2]!;
    const argsText = match[3] || "";

    entityCounts[entityType] = (entityCounts[entityType] || 0) + 1;

    const strMatch = argsText.match(/'([^']+)'/);
    const rawName = strMatch?.[1]?.trim() || "";
    const refs = Array.from(new Set(Array.from(argsText.matchAll(/#(\d+)/g), (m) => `#${m[1]}`)));
    const node: StepEntityNode = {
      id,
      entityType,
      label: rawName || entityType,
      refs,
      tier: getEntityTier(entityType),
    };
    allParsedEntities.set(id, node);

    const isCore = (CORE_STEP_ENTITY_TYPES as readonly string[]).includes(entityType);
    const isSecondary =
      entityType === "PRODUCT_DEFINITION" ||
      entityType === "CLOSED_SHELL" ||
      entityType === "ADVANCED_FACE" ||
      entityType === "CARTESIAN_POINT";

    if (isCore || (isSecondary && allNodes.length < 12)) {
      allNodes.push(node);
    } else if (otherNodes.length < 12) {
      otherNodes.push(node);
    }
  }

  if (allNodes.length < 12 && otherNodes.length > 0) {
    for (const n of otherNodes) {
      if (allNodes.length >= 12) break;
      allNodes.push(n);
    }
  }

  const selectedNodes = allNodes.slice(0, 12);
  const tiers: [StepEntityNode[], StepEntityNode[], StepEntityNode[]] = [[], [], []];
  for (const node of selectedNodes) {
    tiers[node.tier].push(node);
  }

  const nodePositions = new Map<string, { x: number; y: number; w: number; h: number }>();
  const colX = [36, 336, 636];
  const cardW = 248;
  const cardH = 68;

  tiers.forEach((tierNodes, tierIdx) => {
    tierNodes.forEach((node, rowIdx) => {
      const x = colX[tierIdx]!;
      const y = 74 + rowIdx * 92;
      nodePositions.set(node.id, { x, y, w: cardW, h: cardH });
    });
  });

  const maxRows = Math.max(tiers[0].length, tiers[1].length, tiers[2].length, 2);
  const svgWidth = 920;
  const svgHeight = Math.max(300, 96 + maxRows * 92);

  // Build directed edges from actual #id references in entity argument lists (direct + 1-hop transitive)
  const edgePaths: string[] = [];
  const drawnPairs = new Set<string>();

  const addEdge = (fromId: string, toId: string, relationLabel?: string) => {
    const key = `${fromId}->${toId}`;
    if (drawnPairs.has(key) || fromId === toId) return;
    const src = nodePositions.get(fromId);
    const dst = nodePositions.get(toId);
    if (!src || !dst) return;
    drawnPairs.add(key);

    const x1 = src.x <= dst.x ? src.x + src.w : src.x;
    const y1 = src.y + src.h / 2;
    const x2 = src.x <= dst.x ? dst.x : dst.x + dst.w;
    const y2 = dst.y + dst.h / 2;
    const dx = Math.max(48, Math.abs(x2 - x1) * 0.45);
    const c1x = src.x <= dst.x ? x1 + dx : x1 - dx;
    const c2x = src.x <= dst.x ? x2 - dx : x2 + dx;

    edgePaths.push(
      `<path d="M ${x1} ${y1} C ${c1x} ${y1}, ${c2x} ${y2}, ${x2} ${y2}" fill="none" stroke="#38bdf8" stroke-width="1.75" stroke-opacity="0.7" marker-end="url(#step-express-arrow)" />`,
    );
    if (relationLabel) {
      const mx = (x1 + x2) / 2;
      const my = (y1 + y2) / 2 - 6;
      edgePaths.push(
        `<text x="${mx}" y="${my}" text-anchor="middle" fill="#94a3b8" font-family="monospace" font-size="9.5">${escapeXml(relationLabel)}</text>`,
      );
    }
  };

  for (const node of selectedNodes) {
    for (const ref of node.refs) {
      if (nodePositions.has(ref)) {
        addEdge(node.id, ref, ref);
      } else {
        const intermediate = allParsedEntities.get(ref);
        if (intermediate) {
          for (const subRef of intermediate.refs) {
            if (nodePositions.has(subRef)) {
              addEdge(node.id, subRef, `${ref}→${subRef}`);
            }
          }
        }
      }
    }
  }

  const tierColors: { stroke: string; badgeBg: string; badgeFg: string; title: string }[] = [
    {
      stroke: "#38bdf8",
      badgeBg: "rgba(56, 189, 248, 0.16)",
      badgeFg: "#38bdf8",
      title: "TIER 1 · PRODUCT & ASSEMBLY STRUCTURE",
    },
    {
      stroke: "#a855f7",
      badgeBg: "rgba(168, 85, 247, 0.16)",
      badgeFg: "#c084fc",
      title: "TIER 2 · SHAPE REPRESENTATION",
    },
    {
      stroke: "#10b981",
      badgeBg: "rgba(16, 185, 129, 0.16)",
      badgeFg: "#34d399",
      title: "TIER 3 · B-REP SOLID & PLACEMENT",
    },
  ];

  const headersSvg = tierColors
    .map(
      (t, idx) => `
      <g transform="translate(${colX[idx]}, 24)">
        <rect width="${cardW}" height="30" rx="6" fill="#0f172a" stroke="${t.stroke}" stroke-opacity="0.45" />
        <text x="12" y="19" fill="${t.badgeFg}" font-family="monospace" font-size="10" font-weight="700">${escapeXml(t.title)}</text>
      </g>`,
    )
    .join("\n");

  const nodesSvg = selectedNodes
    .map((node) => {
      const pos = nodePositions.get(node.id);
      if (!pos) return "";
      const palette = tierColors[node.tier]!;
      const shortType = node.entityType.length > 31 ? `${node.entityType.slice(0, 29)}..` : node.entityType;
      const shortLabel = node.label.length > 30 ? `${node.label.slice(0, 28)}..` : node.label;
      const refsPreview = node.refs.length > 0 ? `refs: ${node.refs.slice(0, 4).join(", ")}` : "ISO-10303-21 entity";

      return `
      <g transform="translate(${pos.x}, ${pos.y})">
        <rect width="${pos.w}" height="${pos.h}" rx="8" fill="#111827" stroke="${palette.stroke}" stroke-width="1.5" />
        <rect x="10" y="10" width="44" height="18" rx="4" fill="${palette.badgeBg}" />
        <text x="32" y="22" text-anchor="middle" fill="${palette.badgeFg}" font-family="monospace" font-size="10.5" font-weight="700">${escapeXml(node.id)}</text>
        <text x="62" y="22" fill="#f8fafc" font-family="monospace" font-size="10.5" font-weight="700">${escapeXml(shortType)}</text>
        <text x="12" y="42" fill="#cbd5e1" font-family="sans-serif" font-size="11.5" font-weight="600">${escapeXml(shortLabel)}</text>
        <text x="12" y="58" fill="#64748b" font-family="monospace" font-size="9.5">${escapeXml(refsPreview)}</text>
      </g>`;
    })
    .join("\n");

  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${svgWidth} ${svgHeight}" width="100%" height="100%">
    <defs>
      <marker id="step-express-arrow" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
        <path d="M 0 1 L 10 5 L 0 9 z" fill="#38bdf8" />
      </marker>
    </defs>
    <rect width="${svgWidth}" height="${svgHeight}" rx="8" fill="#090d16" />
    ${headersSvg}
    ${edgePaths.join("\n")}
    ${nodesSvg}
  </svg>`;

  return {
    svg,
    entityCounts,
    totalEntities: Math.max(totalEntities, selectedNodes.length),
  };
}

function highlightStepLine(line: string): React.ReactNode {
  if (!line) return " ";
  const tokenRegex =
    /(\/\*[\s\S]*?\*\/|'(?:''|[^'])*'|\b(?:ISO-10303-21|END-ISO-10303-21|HEADER|ENDSEC|DATA)\s*;?|#[0-9]+|\.[A-Z0-9_]+\.|\b[A-Z][A-Z0-9_]{2,}\b|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/g;

  const parts: React.ReactNode[] = [];
  let lastIdx = 0;
  let match: RegExpExecArray | null;
  let tokenKey = 0;

  while ((match = tokenRegex.exec(line)) !== null) {
    if (match.index > lastIdx) {
      parts.push(line.slice(lastIdx, match.index));
    }
    const token = match[0]!;
    let color = "var(--ms-text-1)";
    let fontWeight: number | undefined;

    if (token.startsWith("/*")) {
      color = "var(--ms-text-3)";
    } else if (token.startsWith("'")) {
      color = "#34d399";
    } else if (/^(?:ISO-10303-21|END-ISO-10303-21|HEADER|ENDSEC|DATA)\b/.test(token)) {
      color = "#c084fc";
      fontWeight = 700;
    } else if (token.startsWith("#")) {
      color = "#fbbf24";
      fontWeight = 600;
    } else if (token.startsWith(".") && token.endsWith(".")) {
      color = "#f472b6";
    } else if (/^[A-Z][A-Z0-9_]{2,}$/.test(token)) {
      color = "#38bdf8";
      fontWeight = 600;
    } else {
      color = "#a78bfa";
    }

    parts.push(
      <span key={tokenKey++} style={{ color, ...(fontWeight ? { fontWeight } : {}) }}>
        {token}
      </span>,
    );
    lastIdx = tokenRegex.lastIndex;
  }

  if (lastIdx < line.length) {
    parts.push(line.slice(lastIdx));
  }

  return parts;
}

function Loader() {
  const { progress } = useProgress();
  return (
    <Html center>
      <Box
        p={4}
        display="flex"
        justifyContent="center"
        alignItems="center"
        bg="var(--color-canvas-subtle)"
        borderRadius="8px"
        width="200px"
      >
        <Spinner size="medium" />
        <Text style={{ marginLeft: "12px" }}>{progress.toFixed(0)}% loaded</Text>
      </Box>
    </Html>
  );
}

function CameraController({
  controlsRef,
  presetTrigger,
}: {
  controlsRef: React.RefObject<OrbitControlsImpl | null>;
  presetTrigger: { preset: CameraPreset; timestamp: number } | null;
}) {
  const { camera } = useThree();

  useEffect(() => {
    if (!presetTrigger || !controlsRef.current) return;
    const controls = controlsRef.current;
    const target = controls.target || new THREE.Vector3(0, 0, 0);
    const dist = 50;

    switch (presetTrigger.preset) {
      case "iso": {
        const d = dist / Math.sqrt(3);
        camera.position.set(target.x + d, target.y + d, target.z + d);
        break;
      }
      case "top": {
        camera.position.set(target.x, target.y + dist, target.z + 0.001);
        break;
      }
      case "front": {
        camera.position.set(target.x, target.y, target.z + dist);
        break;
      }
      case "right": {
        camera.position.set(target.x + dist, target.y, target.z);
        break;
      }
      case "reset": {
        camera.position.set(0, 0, 50);
        target.set(0, 0, 0);
        break;
      }
    }
    camera.lookAt(target);
    controls.update();
  }, [presetTrigger, camera, controlsRef]);

  return null;
}

interface RawStepMeshData {
  name?: string | undefined;
  color?: number[] | undefined;
  faceIds?: number[] | undefined;
  attributes: {
    position: { array: ArrayLike<number> };
    normal?: { array: ArrayLike<number> } | undefined;
  };
  index?: { array: ArrayLike<number> } | undefined;
}

const gltfLoaderSingleton = new GLTFLoader();

async function cadComponentsToRawMeshes(components: CadComponent[]): Promise<RawStepMeshData[]> {
  const out: RawStepMeshData[] = [];
  for (const comp of components) {
    if (comp.proceduralMesh && comp.proceduralMesh.vertices.length >= 9) {
      out.push({
        attributes: {
          position: { array: comp.proceduralMesh.vertices },
          normal:
            comp.proceduralMesh.normals && comp.proceduralMesh.normals.length === comp.proceduralMesh.vertices.length
              ? { array: comp.proceduralMesh.normals }
              : undefined,
        },
        index:
          comp.proceduralMesh.indices && comp.proceduralMesh.indices.length > 0
            ? { array: comp.proceduralMesh.indices }
            : undefined,
        name: comp.name,
        color: comp.proceduralMesh.color,
      });
      continue;
    }

    const uri = comp.cad?.uri;
    if (typeof uri === "string" && (uri.startsWith("data:") || uri.startsWith("http") || uri.startsWith("/"))) {
      try {
        const gltf = await gltfLoaderSingleton.loadAsync(uri);
        try {
          gltf.scene.traverse((child) => {
            if ((child as THREE.Mesh).isMesh) {
              const mesh = child as THREE.Mesh;
              const posAttr = mesh.geometry.getAttribute("position");
              if (!posAttr) return;
              const normAttr = mesh.geometry.getAttribute("normal");
              const idxAttr = mesh.geometry.getIndex();
              const mat = mesh.material as THREE.MeshStandardMaterial | undefined;
              const col = mat?.color ? [mat.color.r, mat.color.g, mat.color.b, mat.opacity ?? 1] : undefined;
              out.push({
                attributes: {
                  position: { array: Array.from(posAttr.array as Iterable<number>) },
                  normal: normAttr ? { array: Array.from(normAttr.array as Iterable<number>) } : undefined,
                },
                index: idxAttr ? { array: Array.from(idxAttr.array as Iterable<number>) } : undefined,
                name: comp.name || mesh.name || "OpenSCAD_Solid",
                color: col,
              });
            }
          });
        } finally {
          gltf.scene.traverse((child) => {
            const mesh = child as THREE.Mesh;
            if (mesh.geometry) mesh.geometry.dispose();
            const mats = Array.isArray(mesh.material) ? mesh.material : mesh.material ? [mesh.material] : [];
            for (const mat of mats) {
              if (!mat) continue;
              for (const val of Object.values(mat)) {
                if (val && typeof val === "object" && (val as THREE.Texture).isTexture) {
                  (val as THREE.Texture).dispose();
                }
              }
              mat.dispose();
            }
          });
        }
      } catch {
        // Skip unloaded GLB part
      }
    }
  }
  return out;
}

const AutoSweepDriver: React.FC<{
  enabled: boolean;
  onSweepOffset: (offset: number) => void;
}> = ({ enabled, onSweepOffset }) => {
  const phaseRef = useRef(0);
  const accumRef = useRef(0);
  const lastEmittedRef = useRef<number>(Number.NaN);
  useFrame((_, delta) => {
    if (!enabled) return;
    const dt = Math.min(delta, 0.05);
    phaseRef.current += dt * 0.72;
    accumRef.current += dt;
    if (accumRef.current >= 0.066) {
      accumRef.current = 0;
      const nextOffset = Math.sin(phaseRef.current) * 0.82;
      if (Number.isNaN(lastEmittedRef.current) || Math.abs(nextOffset - lastEmittedRef.current) > 0.005) {
        lastEmittedRef.current = nextOffset;
        onSweepOffset(nextOffset);
      }
    }
  });
  return null;
};

const StepMeshItem: React.FC<{
  geo: THREE.BufferGeometry;
  offset: [number, number, number];
  compName: string;
  colorRgba: number[] | null;
  renderMode: RenderMode;
  solidPlane: THREE.Plane | null;
  wirePlane: THREE.Plane | null;
  activeClippingPlanes: THREE.Plane[];
  dark: boolean;
  isDefective: boolean;
  onMeshClick: (e: { point: THREE.Vector3; camera: THREE.Camera; stopPropagation: () => void }) => void;
}> = ({
  geo,
  offset,
  compName,
  colorRgba,
  renderMode,
  solidPlane,
  wirePlane,
  activeClippingPlanes,
  dark,
  isDefective,
  onMeshClick,
}) => {
  const { gl } = useThree();
  const alloyProps = useMemo(() => {
    const tuple: [number, number, number, number] | undefined =
      colorRgba && colorRgba.length >= 3
        ? [
            Number(colorRgba[0]),
            Number(colorRgba[1]),
            Number(colorRgba[2]),
            colorRgba[3] !== undefined ? Number(colorRgba[3]) : 1,
          ]
        : undefined;
    return resolveHeroAlloyConfig(gl, compName, tuple, dark);
  }, [gl, compName, colorRgba, dark]);

  const partAlpha = colorRgba && colorRgba[3] !== undefined ? Number(colorRgba[3]) : 1.0;
  const effectiveOpacity = renderMode === "xray" ? Math.min(partAlpha, 0.35) : partAlpha;
  const isTranslucent = effectiveOpacity < 1.0;

  return (
    <group>
      <mesh geometry={geo} position={offset} onClick={onMeshClick}>
        <meshPhysicalMaterial
          {...alloyProps}
          wireframe={renderMode === "wireframe"}
          transparent={isTranslucent}
          opacity={effectiveOpacity}
          depthWrite={!isTranslucent}
          polygonOffset={renderMode === "shaded"}
          polygonOffsetFactor={1}
          polygonOffsetUnits={1}
          side={THREE.DoubleSide}
          clippingPlanes={activeClippingPlanes}
          clipShadows={true}
        />
      </mesh>
      {renderMode === "shaded" && !isDefective && (
        <CadEdgeOverlay
          geometry={geo}
          position={offset}
          dark={dark}
          opacity={isTranslucent ? 0.45 : 0.8}
          clippingPlanes={activeClippingPlanes}
        />
      )}
      {renderMode === "section" && solidPlane && wirePlane && (
        <SplitSectionGeometryPasses
          geometry={geo}
          solidPlane={solidPlane}
          wirePlane={wirePlane}
          position={offset}
          dark={dark}
          showStencilMask={true}
          showWireOpposite={true}
        />
      )}
      {isDefective && (
        <lineSegments position={offset}>
          <edgesGeometry args={[geo, 15]} />
          <lineBasicMaterial color="#f97316" depthTest={false} transparent opacity={0.95} />
        </lineSegments>
      )}
    </group>
  );
};

const CadStepViewer: React.FC<CadStepViewerProps> = ({
  artifactId,
  viewConfig,
  dialect,
  isFullScreen,
  onPinCreated,
  verificationOverlay,
}) => {
  const toast = useToast();
  const effectiveDialect = (dialect || viewConfig?.dialect || "step").toLowerCase();
  const isScadDialect = effectiveDialect === "scad" || effectiveDialect === "csg";
  const effectiveVerificationOverlay: Verification3DOverlayPayload | undefined =
    verificationOverlay || viewConfig?.verificationOverlay;

  const boundaryDefectPins = useMemo(() => {
    if (!effectiveVerificationOverlay?.spatialPins) return [];
    return effectiveVerificationOverlay.spatialPins.filter(
      (pin) =>
        pin.contractId?.startsWith("watertight_") ||
        pin.label.toLowerCase().includes("watertight") ||
        pin.label.toLowerCase().includes("boundary") ||
        pin.label.toLowerCase().includes("non-manifold") ||
        pin.severity === "error" ||
        pin.severity === "warning",
    );
  }, [effectiveVerificationOverlay]);

  const [viewTab, setViewTab] = useState<StepViewTab>("3d");
  const [simulateMilling, setSimulateMilling] = useState<boolean>(false);
  const [stepSource, setStepSource] = useState<string>(
    () =>
      viewConfig?.code ||
      viewConfig?.stepCode ||
      viewConfig?.stepSource ||
      viewConfig?.source ||
      viewConfig?.content ||
      "",
  );
  const [isLoadingSource, setIsLoadingSource] = useState<boolean>(false);
  const [copied, setCopied] = useState<boolean>(false);

  const [geometries, setGeometries] = useState<THREE.BufferGeometry[] | null>(null);
  const [assemblyCenter, setAssemblyCenter] = useState<THREE.Vector3 | null>(null);
  const [assemblyScale, setAssemblyScale] = useState<number>(1);
  const [explosionFactor, setExplosionFactor] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [renderMode, setRenderMode] = useState<RenderMode>("shaded");
  const [clipAxis, setClipAxis] = useState<ClipAxis>("none");
  const [clipOffset, setClipOffset] = useState<number>(0);
  const [autoSweep, setAutoSweep] = useState<boolean>(false);
  const [autoTurntable, setAutoTurntable] = useState<boolean>(false);
  const [showSubsystems, setShowSubsystems] = useState<boolean>(false);
  const [assemblyVisibility, setAssemblyVisibility] = useState<AssemblyVisibilityState>(() =>
    createDefaultAssemblyVisibility(),
  );
  const [showGdt, setShowGdt] = useState<boolean>(true);
  const [probedPoint, setProbedPoint] = useState<{
    position: [number, number, number];
    worldPosition?: [number, number, number];
    partName: string;
  } | null>(null);
  const [isPinMode, setIsPinMode] = useState(false);
  const [enableSsao, setEnableSsao] = useState<boolean>(false);
  const [measureMode, setMeasureMode] = useState<boolean>(false);
  const [measurePoints, setMeasurePoints] = useState<CadMeasurePoint[]>([]);
  const [presetTrigger, setPresetTrigger] = useState<{ preset: CameraPreset; timestamp: number } | null>(null);
  const controlsRef = useRef<OrbitControlsImpl | null>(null);
  const stepSourceRef = useRef(stepSource);
  useEffect(() => {
    stepSourceRef.current = stepSource;
  }, [stepSource]);

  const clipNormalTuple = useMemo<[number, number, number] | null>(() => {
    if (clipAxis === "x") return [-1, 0, 0];
    if (clipAxis === "y") return [0, -1, 0];
    if (clipAxis === "z") return [0, 0, -1];
    return null;
  }, [clipAxis]);

  const { solidPlane, wirePlane } = useMemo(() => {
    if (!clipNormalTuple) {
      return { solidPlane: null as THREE.Plane | null, wirePlane: null as THREE.Plane | null };
    }
    const [nx, ny, nz] = clipNormalTuple;
    const d = clipOffset * 22;
    return {
      solidPlane: new THREE.Plane(new THREE.Vector3(nx, ny, nz), d),
      wirePlane: new THREE.Plane(new THREE.Vector3(-nx, -ny, -nz), -d),
    };
  }, [clipNormalTuple, clipOffset]);

  const activeClippingPlanes = useMemo(() => (solidPlane ? [solidPlane] : []), [solidPlane]);

  const handleRenderModeChange = (mode: RenderMode) => {
    setRenderMode(mode);
    if (mode === "section" && clipAxis === "none") {
      setClipAxis("x");
    }
  };

  const navigate = useNavigate();

  const stepUrl: string =
    viewConfig?.url || viewConfig?.stepUrl || viewConfig?.fileUrl || viewConfig?.downloadUrl || viewConfig?.path || "";

  const modelTitle: string =
    viewConfig?.title ||
    viewConfig?.modelName ||
    (typeof stepUrl === "string" && stepUrl.split("/").pop()) ||
    (isScadDialect ? "OpenSCAD CSG Model" : "STEP CAD Assembly");

  useEffect(() => {
    const inlineCode =
      viewConfig?.code || viewConfig?.stepCode || viewConfig?.stepSource || viewConfig?.source || viewConfig?.content;
    if (typeof inlineCode === "string" && inlineCode.trim().length > 0) {
      setStepSource(inlineCode);
    }
  }, [viewConfig]);

  // Lazily fetch raw STEP source when user switches to "code" or "diagram"
  useEffect(() => {
    if (viewTab !== "code" && viewTab !== "diagram") return;
    const inlineCode =
      viewConfig?.code || viewConfig?.stepCode || viewConfig?.stepSource || viewConfig?.source || viewConfig?.content;
    if (typeof inlineCode === "string" && inlineCode.trim().length > 0) {
      setStepSource(inlineCode);
      return;
    }
    if (stepSource.trim().length > 0) return;

    if (!stepUrl) {
      return;
    }

    let cancelled = false;
    setIsLoadingSource(true);

    async function fetchStepText() {
      try {
        const res = await fetch(stepUrl);
        if (res.ok) {
          const text = await res.text();
          if (!cancelled && text.trim().length > 0) {
            setStepSource(text);
            return;
          }
        }
        if (!stepUrl.startsWith("http") && !stepUrl.startsWith("/api")) {
          const fallbackRes = await fetch(`/api${stepUrl.startsWith("/") ? "" : "/"}${stepUrl}`);
          if (fallbackRes.ok) {
            const text = await fallbackRes.text();
            if (!cancelled && text.trim().length > 0) {
              setStepSource(text);
              return;
            }
          }
        }
      } catch {
        // Ignore fetch error
      } finally {
        if (!cancelled) {
          setIsLoadingSource(false);
        }
      }
    }

    fetchStepText();
    return () => {
      cancelled = true;
    };
  }, [viewTab, stepUrl, stepSource, viewConfig]);

  const effectiveStepSource = stepSource;

  const isStepNc = useMemo(() => {
    if (!effectiveStepSource.trim()) return false;
    return (
      isStepNcContent(effectiveStepSource) ||
      /\b(?:MACHINING_WORKINGSTEP|MILLING_CUTTING_TOOL|AP238|ISO-14649|CUTTER_LOCATION_TRAJECTORY)\b/i.test(
        effectiveStepSource,
      )
    );
  }, [effectiveStepSource]);

  const { theme } = useTheme();
  const isDark = theme === "dark";

  const pregenExpressSvg = typeof viewConfig?.expressSvg === "string" ? viewConfig.expressSvg : "";
  const pregenGdtOverlay = viewConfig?.gdtOverlay as GdtOverlayPayload | undefined;

  const expressDiagram = useMemo(() => {
    if (viewTab !== "diagram" && viewTab !== "code") {
      return {
        svg: "",
        entityCounts: Object.fromEntries(CORE_STEP_ENTITY_TYPES.map((k) => [k, 0])),
        totalEntities: 0,
      };
    }
    const parsed = parseStepExpressDiagram(effectiveStepSource);
    const rawSvg = pregenExpressSvg.trim().length > 0 ? pregenExpressSvg : parsed.svg;
    const themedSvg = adaptSvgMarkupForTheme(rawSvg, isDark);
    return {
      ...parsed,
      svg:
        typeof DOMPurify.sanitize === "function"
          ? DOMPurify.sanitize(themedSvg, { USE_PROFILES: { svg: true, svgFilters: true } })
          : themedSvg,
    };
  }, [viewTab, pregenExpressSvg, effectiveStepSource, isDark]);

  const gdtOverlay = useMemo<GdtOverlayPayload | null>(() => {
    if (pregenGdtOverlay) return pregenGdtOverlay;
    if (viewTab !== "3d" || isScadDialect || !effectiveStepSource.trim()) return null;
    const payload = extractStepGdtOverlay(effectiveStepSource);
    return payload.callouts.length > 0 || payload.datums.length > 0 ? payload : null;
  }, [viewTab, isScadDialect, effectiveStepSource, pregenGdtOverlay]);

  const handleOpenInModelScriptEditor = () => {
    const targetUrl = buildEditorUrlForArtifact({
      artifactId: artifactId ?? viewConfig?.artifactId ?? viewConfig?.id,
      viewType: "cad-step",
      viewConfig,
      code: stepSource.trim().length > 0 ? stepSource : viewConfig?.code || viewConfig?.stepSource || undefined,
      title: modelTitle,
      dialect: isScadDialect ? "scad" : "step",
    });
    navigate(targetUrl);
  };

  const handleCopySource = async () => {
    try {
      await navigator.clipboard.writeText(effectiveStepSource);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      toast.error("Failed to copy CAD source to clipboard");
    }
  };

  useEffect(() => {
    let active = true;
    let readyTimer: ReturnType<typeof setTimeout> | null = null;

    const applyRawMeshes = (rawMeshes: RawStepMeshData[]) => {
      const geos: THREE.BufferGeometry[] = [];
      const boundingBox = new THREE.Box3();

      for (const meshData of rawMeshes) {
        const geo = new THREE.BufferGeometry();
        geo.setAttribute("position", new THREE.Float32BufferAttribute(meshData.attributes.position.array, 3));
        if (meshData.attributes.normal) {
          geo.setAttribute("normal", new THREE.Float32BufferAttribute(meshData.attributes.normal.array, 3));
        } else {
          geo.computeVertexNormals();
        }
        if (meshData.index) {
          geo.setIndex(new THREE.Uint32BufferAttribute(meshData.index.array, 1));
        }
        ensureGeometryBrushedUvs(geo);
        geo.userData = {
          name: meshData.name,
          color: meshData.color,
          faceIds: meshData.faceIds,
        };
        geo.computeBoundingSphere();
        geo.computeBoundingBox();
        if (geo.boundingBox) {
          boundingBox.union(geo.boundingBox);
        }
        geos.push(geo);
      }

      const center = new THREE.Vector3();
      boundingBox.getCenter(center);

      const sphere = new THREE.Sphere();
      boundingBox.getBoundingSphere(sphere);
      const scale = sphere.radius > 0 ? 20 / sphere.radius : 1;

      setGeometries(geos);
      setAssemblyCenter(center);
      setAssemblyScale(scale);
    };

    async function loadStep() {
      try {
        setError(null);
        let rawMeshes: RawStepMeshData[] | null = null;
        let resolvedSource = "";

        // 1. Direct meshes array already supplied in viewConfig
        if (Array.isArray(viewConfig?.meshes) && viewConfig.meshes.length > 0) {
          rawMeshes = viewConfig.meshes;
        } else if (stepUrl) {
          // Fast-path: check for pre-tessellated CAD mesh endpoint
          const meshFastPathUrl =
            viewConfig?.meshUrl ||
            (typeof stepUrl === "string" && stepUrl.includes("/resources/")
              ? stepUrl.replace("/resources/", "/cad-mesh/")
              : null);

          if (meshFastPathUrl) {
            try {
              const res = await fetch(meshFastPathUrl);
              if (res.ok) {
                const cachedData = await res.json();
                if (cachedData && Array.isArray(cachedData.meshes) && cachedData.meshes.length > 0) {
                  rawMeshes = cachedData.meshes;
                }
              }
            } catch {
              // Fallback to convertCadGeometry below
            }
          }

          // Fallback: Fetch converted CAD geometry from backend converter
          if (!rawMeshes) {
            try {
              const result = await convertCadGeometry(stepUrl);
              if (result && Array.isArray(result.meshes) && result.meshes.length > 0) {
                rawMeshes = result.meshes;
              }
            } catch {
              // Fall back to client-side tessellation below
            }
          }
        }

        // 2. Client-side tessellation fallback from inline source or fetched text
        if (!rawMeshes || rawMeshes.length === 0) {
          resolvedSource =
            viewConfig?.code ||
            viewConfig?.stepCode ||
            viewConfig?.stepSource ||
            viewConfig?.source ||
            viewConfig?.content ||
            stepSourceRef.current ||
            "";
          if (!resolvedSource.trim() && stepUrl) {
            try {
              const res = await fetch(stepUrl);
              if (res.ok) {
                resolvedSource = await res.text();
              } else if (!stepUrl.startsWith("http") && !stepUrl.startsWith("/api")) {
                const fallbackRes = await fetch(`/api${stepUrl.startsWith("/") ? "" : "/"}${stepUrl}`);
                if (fallbackRes.ok) {
                  resolvedSource = await fallbackRes.text();
                }
              }
            } catch {
              // Ignore fetch errors
            }
          }
          if (active && resolvedSource.trim().length > 0 && !stepSourceRef.current.trim()) {
            setStepSource(resolvedSource);
          }
          if (resolvedSource.trim().length > 0) {
            if (isScadDialect) {
              try {
                const lspComps = await getCadComponents(
                  viewConfig?.uri || "inmemory://model.scad",
                  undefined,
                  resolvedSource,
                );
                if (Array.isArray(lspComps) && lspComps.length > 0) {
                  rawMeshes = await cadComponentsToRawMeshes(lspComps as CadComponent[]);
                }
              } catch {
                // Handled by empty-mesh error fallback below
              }
            } else {
              const stepMesh = await tessellateStepWithOcct(resolvedSource, { segments: 24 });
              if (stepMesh.triangleCount > 0) {
                const targets = stepMesh.solids.length > 0 ? stepMesh.solids : [stepMesh];
                rawMeshes = targets.map((s) => ({
                  name: s.name,
                  color: s.color ? [s.color[0] ?? 0.7, s.color[1] ?? 0.74, s.color[2] ?? 0.78] : undefined,
                  attributes: {
                    position: { array: s.vertices },
                    normal: { array: s.normals },
                  },
                  index: { array: s.indices },
                }));
              }
            }
          }
        }

        if (rawMeshes && rawMeshes.length > 0 && active) {
          applyRawMeshes(rawMeshes);

          readyTimer = setTimeout(() => {
            if (active) {
              (window as unknown as { __ARTIFACT_READY?: boolean }).__ARTIFACT_READY = true;
            }
          }, 1500);
        } else if (isScadDialect && resolvedSource.trim().length > 0 && active) {
          let resolved = false;
          try {
            const lspComps = await getCadComponents(
              viewConfig?.uri || "inmemory://model.scad",
              undefined,
              resolvedSource,
            );
            if (active && Array.isArray(lspComps) && lspComps.length > 0) {
              const upgraded = await cadComponentsToRawMeshes(lspComps as CadComponent[]);
              if (active && upgraded.length > 0) {
                resolved = true;
                setError(null);
                applyRawMeshes(upgraded);
                (window as unknown as { __ARTIFACT_READY?: boolean }).__ARTIFACT_READY = true;
              }
            }
          } catch {
            // Fall through to empty-mesh error
          }
          if (!resolved && active) {
            setError("No CSG geometry meshes generated for this OpenSCAD model.");
          }
        } else if (active) {
          setError(
            isScadDialect
              ? "No CSG geometry meshes generated for this OpenSCAD model."
              : "No CAD geometry meshes available for this STEP model.",
          );
        }
      } catch (err: unknown) {
        if (active) {
          setError(err instanceof Error ? err.message : "Error parsing CAD file");
        }
      }
    }

    loadStep();

    return () => {
      active = false;
      if (readyTimer) clearTimeout(readyTimer);
    };
  }, [viewConfig, stepUrl, modelTitle, isScadDialect]);

  useEffect(() => {
    return () => {
      geometries?.forEach((g) => g.dispose());
    };
  }, [geometries]);

  const meshItems = useMemo(() => {
    if (!geometries) return [];
    return geometries.map((geo, idx) => {
      const meshCenter = geo.boundingSphere?.center;
      const offset: [number, number, number] =
        assemblyCenter && meshCenter && explosionFactor > 0
          ? [
              (meshCenter.x - assemblyCenter.x) * explosionFactor,
              (meshCenter.y - assemblyCenter.y) * explosionFactor,
              (meshCenter.z - assemblyCenter.z) * explosionFactor,
            ]
          : [0, 0, 0];
      const compName =
        typeof geo.userData?.name === "string" && geo.userData.name.trim().length > 0
          ? geo.userData.name
          : `CAD Component #${idx + 1}`;
      const rgb = Array.isArray(geo.userData?.color) ? (geo.userData.color as number[]) : null;
      const matColor =
        rgb && rgb.length >= 3 ? new THREE.Color(Number(rgb[0]), Number(rgb[1]), Number(rgb[2])) : "#3b526b";
      return { geo, idx, offset, compName, matColor, colorRgba: rgb };
    });
  }, [geometries, assemblyCenter, explosionFactor]);

  useEffect(() => {
    const rawViewArtifactId = viewConfig?.artifactId;
    const bridgeKey =
      (artifactId !== undefined && artifactId !== 0 ? artifactId : undefined) ??
      (rawViewArtifactId !== undefined &&
      rawViewArtifactId !== null &&
      String(rawViewArtifactId).trim() !== "" &&
      String(rawViewArtifactId) !== "0"
        ? (rawViewArtifactId as string | number)
        : undefined) ??
      (typeof viewConfig?.url === "string" && viewConfig.url.trim().length > 0 ? viewConfig.url.trim() : undefined);

    if (bridgeKey === undefined || meshItems.length === 0) return;

    const parts = meshItems.map(({ geo, offset, compName, colorRgba }) => {
      const normalizedRgba: [number, number, number, number] | undefined =
        colorRgba && colorRgba.length >= 3
          ? [
              Number(colorRgba[0]),
              Number(colorRgba[1]),
              Number(colorRgba[2]),
              colorRgba.length >= 4 ? Number(colorRgba[3]) : 1,
            ]
          : undefined;
      return {
        name: compName,
        geometry: geo.clone(),
        offset: [offset[0], offset[1], offset[2]] as [number, number, number],
        ...(normalizedRgba ? { colorRgba: normalizedRgba } : {}),
      };
    });

    // Retain snapshot across unmount (LRU-capped in registry) so switching to VR Rotunda renders live STEP meshes
    registerArtifactRotundaGeometry(bridgeKey, {
      kind: "step-meshes",
      parts,
    });
  }, [artifactId, viewConfig?.artifactId, viewConfig?.url, meshItems]);

  const MAX_HIGHLIGHTED_STEP_LINES = 3000;
  const codeLines = useMemo(
    () => (viewTab === "code" ? effectiveStepSource.split(/\r?\n/) : []),
    [viewTab, effectiveStepSource],
  );
  const { highlightedCodeLines, truncatedStepLineCount } = useMemo(() => {
    const limit = Math.min(codeLines.length, MAX_HIGHLIGHTED_STEP_LINES);
    const items: React.ReactNode[] = new Array(limit);
    for (let i = 0; i < limit; i++) {
      items[i] = highlightStepLine(codeLines[i]!);
    }
    return {
      highlightedCodeLines: items,
      truncatedStepLineCount: Math.max(0, codeLines.length - limit),
    };
  }, [codeLines]);

  return (
    <Box
      width="100%"
      height={isFullScreen ? "100%" : simulateMilling && isStepNc ? "494px" : "450px"}
      borderRadius="0"
      overflow="hidden"
      position="relative"
      display="flex"
      flexDirection="column"
      border="none"
      style={{ background: "transparent" }}
    >
      {/* Top Toolbar with Segmented View Toggle (3D CAD / 2D EXPRESS / Source) */}
      <Box
        height="44px"
        minHeight="44px"
        px={3}
        display="flex"
        alignItems="center"
        justifyContent="space-between"
        bg="var(--surface-hud, rgba(14, 20, 36, 0.85))"
        borderBottom="1px solid var(--color-border-default, #30363d)"
        zIndex={20}
      >
        <Box display="flex" alignItems="center" gap={2} minWidth={0}>
          {!isFullScreen && (
            <Text
              style={{
                fontSize: "13px",
                fontWeight: 600,
                color: "var(--color-fg-default, #e6edf3)",
                whiteSpace: "nowrap",
                overflow: "hidden",
                textOverflow: "ellipsis",
              }}
            >
              {modelTitle}
            </Text>
          )}
          <span
            style={{
              fontSize: "10px",
              fontWeight: 600,
              padding: "2px 7px",
              borderRadius: "999px",
              background: "rgba(56, 189, 248, 0.15)",
              color: "#38bdf8",
              border: "1px solid rgba(56, 189, 248, 0.35)",
              fontFamily: "var(--font-mono, monospace)",
              whiteSpace: "nowrap",
            }}
          >
            {isScadDialect ? "OpenSCAD CSG" : "ISO-10303-21 STEP"}
          </span>
          {effectiveVerificationOverlay && (
            <span
              style={{
                fontSize: "10px",
                fontWeight: 600,
                padding: "2px 7px",
                borderRadius: "999px",
                background: effectiveVerificationOverlay.isCertifiedSafe
                  ? "rgba(16, 185, 129, 0.15)"
                  : "rgba(239, 68, 68, 0.15)",
                color: effectiveVerificationOverlay.isCertifiedSafe ? "#34d399" : "#f87171",
                border: `1px solid ${
                  effectiveVerificationOverlay.isCertifiedSafe ? "rgba(16, 185, 129, 0.35)" : "rgba(239, 68, 68, 0.35)"
                }`,
                fontFamily: "var(--font-mono, monospace)",
                whiteSpace: "nowrap",
              }}
            >
              {effectiveVerificationOverlay.isCertifiedSafe
                ? "🛡️ CERTIFIED WATERTIGHT"
                : `⚠️ ${boundaryDefectPins.length > 0 ? "TOPOLOGY DEFECT" : "CONTRACT VIOLATION"}`}
            </span>
          )}
        </Box>

        <Box display="flex" alignItems="center" gap={2}>
          {isStepNc && (
            <Button
              size="small"
              variant={simulateMilling ? "primary" : "default"}
              onClick={() => setSimulateMilling((prev) => !prev)}
              aria-pressed={simulateMilling}
            >
              {simulateMilling ? "Back to 3D CAD" : "Simulate Milling"}
            </Button>
          )}
          <div
            role="tablist"
            aria-label="CAD Viewer Mode"
            style={{
              display: "inline-flex",
              background: "var(--color-canvas-default, rgba(15, 23, 42, 0.75))",
              border: "1px solid var(--color-border-default, #30363d)",
              borderRadius: "6px",
              padding: "2px",
              gap: "2px",
            }}
          >
            {[
              { id: "3d" as const, label: "3D CAD" },
              { id: "diagram" as const, label: isScadDialect ? "CSG Entities" : "2D EXPRESS" },
              { id: "code" as const, label: "Source" },
            ].map((tab) => {
              const active = !simulateMilling && viewTab === tab.id;
              return (
                <button
                  key={tab.id}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  onClick={() => {
                    setSimulateMilling(false);
                    setViewTab(tab.id);
                  }}
                  style={{
                    background: active ? "rgba(56, 189, 248, 0.2)" : "transparent",
                    color: active ? "#38bdf8" : "var(--color-fg-muted, #8b949e)",
                    border: active ? "1px solid rgba(56, 189, 248, 0.4)" : "1px solid transparent",
                    borderRadius: "4px",
                    padding: "3px 10px",
                    fontSize: "11px",
                    fontWeight: 600,
                    cursor: "pointer",
                    transition: "all 0.15s ease",
                  }}
                >
                  {tab.label}
                </button>
              );
            })}
          </div>
        </Box>
      </Box>

      {/* Main Content Area */}
      <Box flex={1} position="relative" overflow="hidden" display="flex" flexDirection="column">
        {simulateMilling && isStepNc ? (
          <Suspense
            fallback={
              <Box flex={1} display="flex" justifyContent="center" alignItems="center" height="100%">
                <Spinner size="medium" />
                <Text style={{ marginLeft: "12px" }}>Loading Milling Simulator...</Text>
              </Box>
            }
          >
            <GCodeViewer viewConfig={{ data: effectiveStepSource, format: "step-nc" }} isFullScreen={isFullScreen} />
          </Suspense>
        ) : (
          <>
            {viewTab === "3d" && (
              <Box flex={1} position="relative" width="100%" height="100%" style={{ background: "transparent" }}>
                {error ? (
                  <Box
                    p={4}
                    height="100%"
                    display="flex"
                    flexDirection="column"
                    justifyContent="center"
                    alignItems="center"
                    gap={3}
                    backgroundColor="var(--color-danger-subtle)"
                  >
                    <Text style={{ color: "var(--color-danger-fg)", fontWeight: 500 }}>{error}</Text>
                    <Box display="flex" gap={2}>
                      {isStepNc && (
                        <Button size="small" variant="primary" onClick={() => setSimulateMilling(true)}>
                          Simulate Milling
                        </Button>
                      )}
                      <Button size="small" onClick={() => setViewTab("diagram")}>
                        Switch to 2D EXPRESS Diagram
                      </Button>
                      <Button size="small" onClick={() => setViewTab("code")}>
                        View STEP Source
                      </Button>
                    </Box>
                  </Box>
                ) : !geometries ? (
                  <Box
                    p={4}
                    display="flex"
                    justifyContent="center"
                    alignItems="center"
                    height="100%"
                    style={{ background: "transparent" }}
                  >
                    <Spinner size="medium" />
                    <Text style={{ marginLeft: "12px" }}>Parsing CAD model...</Text>
                  </Box>
                ) : (
                  <>
                    <ViewportCameraControls
                      onPresetSelect={(preset) => setPresetTrigger({ preset, timestamp: Date.now() })}
                      renderMode={renderMode}
                      onRenderModeChange={handleRenderModeChange}
                      clipAxis={clipAxis}
                      onClipAxisChange={(axis) => {
                        setClipAxis(axis);
                        if (axis === "none") setAutoSweep(false);
                      }}
                      clipOffset={clipOffset}
                      onClipOffsetChange={(val) => {
                        setAutoSweep(false);
                        setClipOffset(val);
                      }}
                      autoSweep={autoSweep}
                      onToggleAutoSweep={() => setAutoSweep((s) => !s)}
                      showGdt={showGdt}
                      onToggleGdt={gdtOverlay ? () => setShowGdt((s) => !s) : undefined}
                      gdtCount={gdtOverlay?.callouts.length ?? 0}
                      isPinMode={isPinMode}
                      onTogglePinMode={() => setIsPinMode(!isPinMode)}
                    />

                    {probedPoint && (
                      <Box
                        position="absolute"
                        top={12}
                        right={12}
                        zIndex={10}
                        px={2}
                        py={1}
                        borderRadius="8px"
                        bg="rgba(15, 23, 42, 0.85)"
                        border="1px solid rgba(56, 189, 248, 0.35)"
                        display="flex"
                        alignItems="center"
                        gap={2}
                        style={{ fontFamily: "var(--font-mono, monospace)", fontSize: "11px", color: "#e2e8f0" }}
                      >
                        <span style={{ color: "#38bdf8", fontWeight: 700 }}>{probedPoint.partName}</span>
                        <span>
                          ({probedPoint.position[0].toFixed(2)}, {probedPoint.position[1].toFixed(2)},{" "}
                          {probedPoint.position[2].toFixed(2)})
                        </span>
                        <button
                          type="button"
                          onClick={() => setProbedPoint(null)}
                          style={{
                            background: "none",
                            border: "none",
                            color: "#94a3b8",
                            cursor: "pointer",
                            padding: "0 2px",
                            fontSize: "11px",
                          }}
                          aria-label="Clear surface probe"
                        >
                          ✕
                        </button>
                      </Box>
                    )}

                    <Canvas
                      shadows
                      gl={{ preserveDrawingBuffer: true, localClippingEnabled: true, stencil: true, antialias: true }}
                      camera={{ position: [0, 0, 50], fov: 50 }}
                    >
                      <AutoThumbnailCapture
                        artifactId={artifactId}
                        hasThumbnail={Boolean(viewConfig?.thumbnailUrl || viewConfig?.thumbnail_url)}
                      />
                      <XrSceneBridge>
                        <HeroStudioEnvironment dark={isDark} />
                        <ContactShadows
                          position={[0, -14, 0]}
                          opacity={isDark ? 0.34 : 0.24}
                          scale={56}
                          blur={2.4}
                          far={28}
                        />
                        <AutoSweepDriver enabled={autoSweep && clipAxis !== "none"} onSweepOffset={setClipOffset} />
                        <Suspense fallback={<Loader />}>
                          <group
                            scale={[assemblyScale, assemblyScale, assemblyScale]}
                            position={
                              assemblyCenter
                                ? [
                                    -assemblyCenter.x * assemblyScale,
                                    -assemblyCenter.y * assemblyScale,
                                    -assemblyCenter.z * assemblyScale,
                                  ]
                                : [0, 0, 0]
                            }
                          >
                            {meshItems.map(({ geo, idx, offset, compName, colorRgba }) => {
                              const inferredSubId =
                                inferSubsystemsFromPartNames([{ name: compName }])[0]?.id ?? "general";
                              const pres = resolvePartPresentation(inferredSubId, assemblyVisibility, {
                                isDefaultGhostable: inferredSubId === "shell" || inferredSubId === "mantle",
                                ghostNonIsolated: true,
                              });
                              if (!pres.visible) return null;
                              const effectiveRenderMode: RenderMode =
                                pres.ghosted && renderMode === "shaded" ? "xray" : renderMode;
                              const isDefective = boundaryDefectPins.some(
                                (pin) =>
                                  pin.contractId === `watertight_${compName}` ||
                                  pin.label.includes(compName) ||
                                  (boundaryDefectPins.length > 0 && meshItems.length === 1),
                              );
                              return (
                                <StepMeshItem
                                  key={idx}
                                  geo={geo}
                                  offset={offset}
                                  compName={compName}
                                  colorRgba={colorRgba}
                                  renderMode={effectiveRenderMode}
                                  solidPlane={solidPlane}
                                  wirePlane={wirePlane}
                                  activeClippingPlanes={activeClippingPlanes}
                                  dark={isDark}
                                  isDefective={isDefective}
                                  onMeshClick={(e) => {
                                    e.stopPropagation();
                                    if (measureMode) {
                                      const pt: CadMeasurePoint = [e.point.x, e.point.y, e.point.z];
                                      setMeasurePoints((prev) => (prev.length >= 3 ? [pt] : [...prev, pt]));
                                      return;
                                    }
                                    const invScale = assemblyScale > 1e-9 ? 1 / assemblyScale : 1;
                                    const cadPos: [number, number, number] = [
                                      e.point.x * invScale - offset[0] + (assemblyCenter?.x ?? 0),
                                      e.point.y * invScale - offset[1] + (assemblyCenter?.y ?? 0),
                                      e.point.z * invScale - offset[2] + (assemblyCenter?.z ?? 0),
                                    ];
                                    setProbedPoint({
                                      position: cadPos,
                                      worldPosition: [e.point.x, e.point.y, e.point.z],
                                      partName: compName,
                                    });
                                    if (isPinMode && onPinCreated) {
                                      onPinCreated({
                                        worldPosition: cadPos,
                                        cameraPosition: [e.camera.position.x, e.camera.position.y, e.camera.position.z],
                                        cameraTarget: cadPos,
                                        fieldName: compName,
                                        scalarValue: idx + 1,
                                      });
                                      setIsPinMode(false);
                                    }
                                  }}
                                />
                              );
                            })}
                            {showGdt && gdtOverlay && (
                              <Gdt3dOverlay
                                payload={gdtOverlay}
                                lift={assemblyScale > 1e-9 ? 2.6 / assemblyScale : 2.6}
                                dark={isDark}
                                onSelectCallout={() => setViewTab("code")}
                              />
                            )}
                            {boundaryDefectPins.map((pin) => (
                              <group key={pin.id} position={pin.position}>
                                <mesh>
                                  <sphereGeometry args={[0.5, 16, 16]} />
                                  <meshBasicMaterial color={pin.severity === "error" ? "#ef4444" : "#f97316"} />
                                </mesh>
                                <Html distanceFactor={22} center>
                                  <div
                                    style={{
                                      background: "rgba(15, 23, 42, 0.95)",
                                      border: `1px solid ${pin.severity === "error" ? "#ef4444" : "#f97316"}`,
                                      borderRadius: "6px",
                                      padding: "3px 8px",
                                      whiteSpace: "nowrap",
                                      fontSize: "11px",
                                      fontWeight: 600,
                                      color: "#f8fafc",
                                      boxShadow: "0 4px 12px rgba(0,0,0,0.6)",
                                      pointerEvents: "none",
                                      display: "flex",
                                      alignItems: "center",
                                      gap: "4px",
                                    }}
                                  >
                                    <span>⚠️</span>
                                    <span>{pin.label}</span>
                                  </div>
                                </Html>
                              </group>
                            ))}
                          </group>
                          {renderMode === "section" && solidPlane && (
                            <StencilSectionCapQuad plane={solidPlane} center={[0, 0, 0]} size={48} dark={isDark} />
                          )}
                          {probedPoint?.worldPosition && (
                            <mesh position={probedPoint.worldPosition}>
                              <sphereGeometry args={[0.38, 16, 16]} />
                              <meshBasicMaterial color="#38bdf8" />
                            </mesh>
                          )}
                          <CameraController controlsRef={controlsRef} presetTrigger={presetTrigger} />
                        </Suspense>
                        <SafeOrbitControls
                          controlsRef={controlsRef}
                          isFullScreen={isFullScreen}
                          autoRotate={autoTurntable || assemblyVisibility.autoTurntable}
                        />
                        <StudioSsaoPass enabled={enableSsao} />
                        <CadMeasureOverlay
                          points={measurePoints}
                          mode={measurePoints.length >= 3 ? "angle" : "distance"}
                          unitScale={assemblyScale > 1e-9 ? 1 / assemblyScale : 1}
                          unitLabel="mm"
                          dark={isDark}
                          onClear={() => setMeasurePoints([])}
                        />
                      </XrSceneBridge>
                    </Canvas>
                    <XrViewportOverlay position="bottom-right" />

                    {showSubsystems && meshItems.length > 0 && (
                      <div style={{ position: "absolute", top: 52, right: 12, zIndex: 18 }}>
                        <AssemblyInspectorPanel
                          subsystems={inferSubsystemsFromPartNames(meshItems.map((m) => ({ name: m.compName })))}
                          visibility={assemblyVisibility}
                          dark={isDark}
                          onChangeVisibility={(next) => {
                            setAssemblyVisibility(next);
                            setAutoTurntable(next.autoTurntable);
                            if (Math.abs(next.explodeFactor * 2 - explosionFactor) > 0.01) {
                              setExplosionFactor(next.explodeFactor * 2);
                            }
                          }}
                        />
                      </div>
                    )}

                    <Box
                      position="absolute"
                      bottom={16}
                      left="50%"
                      style={{ transform: "translateX(-50%)" }}
                      display="flex"
                      alignItems="center"
                      bg="var(--color-canvas-overlay)"
                      p={2}
                      borderRadius="8px"
                      boxShadow="var(--color-shadow-medium)"
                      gap={2}
                    >
                      <Text style={{ fontSize: "12px", fontWeight: "bold" }}>Explode</Text>
                      <input
                        type="range"
                        aria-label="Assembly explode factor"
                        min="0"
                        max="2"
                        step="0.01"
                        value={explosionFactor}
                        onChange={(e) => setExplosionFactor(parseFloat(e.target.value))}
                        style={{ width: "130px" }}
                      />
                      <Button
                        size="small"
                        variant={autoTurntable ? "primary" : "default"}
                        onClick={() => {
                          const next = !autoTurntable;
                          setAutoTurntable(next);
                          setAssemblyVisibility((v) => ({ ...v, autoTurntable: next }));
                        }}
                      >
                        Turntable
                      </Button>
                      <Button
                        size="small"
                        variant={enableSsao ? "primary" : "default"}
                        onClick={() => setEnableSsao((s) => !s)}
                      >
                        SSAO
                      </Button>
                      <Button
                        size="small"
                        variant={measureMode ? "primary" : "default"}
                        onClick={() => setMeasureMode((m) => !m)}
                      >
                        Measure
                      </Button>
                      {meshItems.length > 1 && (
                        <Button
                          size="small"
                          variant={showSubsystems ? "primary" : "default"}
                          onClick={() => setShowSubsystems((s) => !s)}
                        >
                          Subsystems
                        </Button>
                      )}
                    </Box>
                  </>
                )}
              </Box>
            )}

            {viewTab === "diagram" && (
              <Box
                flex={1}
                display="flex"
                flexDirection="column"
                overflow="auto"
                p={3}
                bg="var(--color-canvas-default, #0d1117)"
                gap={3}
              >
                <Box display="flex" alignItems="center" justifyContent="space-between" flexWrap="wrap" gap={2}>
                  <Box display="flex" alignItems="center" flexWrap="wrap" gap={2}>
                    {CORE_STEP_ENTITY_TYPES.map((entityName) => (
                      <span
                        key={entityName}
                        style={{
                          fontSize: "10px",
                          fontFamily: "var(--font-mono, monospace)",
                          padding: "2px 8px",
                          borderRadius: "4px",
                          background: "rgba(56, 189, 248, 0.1)",
                          color: "#38bdf8",
                          border: "1px solid rgba(56, 189, 248, 0.25)",
                        }}
                      >
                        {entityName}: {expressDiagram.entityCounts[entityName] ?? 0}
                      </span>
                    ))}
                  </Box>
                  {Boolean(viewConfig?.standalone) && (
                    <Button
                      size="small"
                      variant="primary"
                      leadingVisual={DraftingTriangleIcon}
                      onClick={handleOpenInModelScriptEditor}
                    >
                      Open in ModelScript
                    </Button>
                  )}
                </Box>

                {isLoadingSource ? (
                  <Box flex={1} display="flex" justifyContent="center" alignItems="center" minHeight="240px">
                    <Spinner size="medium" />
                    <Text style={{ marginLeft: "12px" }}>Extracting EXPRESS entity graph...</Text>
                  </Box>
                ) : (
                  <Box
                    flex={1}
                    display="flex"
                    justifyContent="center"
                    alignItems="center"
                    overflow="auto"
                    border="1px solid var(--color-border-default, #30363d)"
                    borderRadius="6px"
                    bg="var(--color-canvas-default, #090d16)"
                    p={2}
                    dangerouslySetInnerHTML={{ __html: expressDiagram.svg }}
                  />
                )}
              </Box>
            )}

            {viewTab === "code" && (
              <Box
                flex={1}
                display="flex"
                flexDirection="column"
                overflow="hidden"
                bg="var(--color-canvas-default, #0d1117)"
              >
                <Box
                  px={3}
                  py={2}
                  display="flex"
                  alignItems="center"
                  justifyContent="space-between"
                  borderBottom="1px solid var(--color-border-default, #30363d)"
                  bg="var(--color-canvas-subtle, #161b22)"
                >
                  <Text
                    style={{
                      fontSize: "11px",
                      fontFamily: "var(--font-mono, monospace)",
                      color: "var(--color-fg-muted, #8b949e)",
                    }}
                  >
                    ISO-10303-21 STEP Physical File · {codeLines.length} lines · {expressDiagram.totalEntities} entities
                  </Text>
                  <Box display="flex" alignItems="center" gap={2}>
                    <Button
                      size="small"
                      leadingVisual={copied ? CheckIcon : CopyIcon}
                      onClick={handleCopySource}
                      aria-label="Copy STEP source"
                    >
                      {copied ? "Copied" : "Copy"}
                    </Button>
                    {Boolean(viewConfig?.standalone) && (
                      <Button
                        size="small"
                        variant="primary"
                        leadingVisual={DraftingTriangleIcon}
                        onClick={handleOpenInModelScriptEditor}
                      >
                        Open in ModelScript
                      </Button>
                    )}
                  </Box>
                </Box>

                {isLoadingSource ? (
                  <Box flex={1} display="flex" justifyContent="center" alignItems="center">
                    <Spinner size="medium" />
                    <Text style={{ marginLeft: "12px" }}>Loading ISO-10303-21 STEP source...</Text>
                  </Box>
                ) : (
                  <Box
                    flex={1}
                    py={2}
                    overflow="auto"
                    style={{
                      fontFamily: "var(--font-mono, monospace)",
                      fontSize: "12px",
                      lineHeight: 1.55,
                    }}
                  >
                    {highlightedCodeLines.map((highlighted, idx) => (
                      <div key={idx} style={{ display: "flex", padding: "0 14px" }}>
                        <span
                          style={{
                            userSelect: "none",
                            width: "40px",
                            minWidth: "40px",
                            textAlign: "right",
                            paddingRight: "14px",
                            color: "var(--color-fg-subtle, #6e7681)",
                            fontSize: "11px",
                          }}
                        >
                          {idx + 1}
                        </span>
                        <span style={{ whiteSpace: "pre", color: "var(--color-fg-default, #e6edf3)" }}>
                          {highlighted}
                        </span>
                      </div>
                    ))}
                    {truncatedStepLineCount > 0 && (
                      <div
                        style={{
                          padding: "10px 14px 14px 54px",
                          color: "var(--color-fg-muted, #8b949e)",
                          fontSize: "11px",
                          fontStyle: "italic",
                        }}
                      >
                        Showing first {MAX_HIGHLIGHTED_STEP_LINES.toLocaleString()} of{" "}
                        {codeLines.length.toLocaleString()} lines ({truncatedStepLineCount.toLocaleString()} lines
                        omitted for performance; use Copy to access the full STEP source).
                      </div>
                    )}
                  </Box>
                )}
              </Box>
            )}
          </>
        )}
      </Box>
    </Box>
  );
};

export default CadStepViewer;
