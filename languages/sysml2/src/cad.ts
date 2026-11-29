// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/sysml2 — 3D Spatial Architecture Extractor for CAD & Digital-Twin Viewers.
 *
 * Extracts SysML v2 `part def` and `part` hierarchies along with spatial/geometry attributes
 * (`length`, `width`, `height`, `radius`, `diameter`, `boundingBox`, `mass`, `position`,
 * `x`, `y`, `z`, `rotation`, and `port` attachments) into 3D `CadComponent`-compatible
 * descriptors backed by clean watertight procedural box and cylinder meshes.
 */

import { collectCstLeaves, parseSysmlSource, type SysmlCstNode } from "./cst-utils.js";

export interface Sysml2ProceduralMeshData {
  vertices: number[];
  indices: number[];
  normals: number[];
  color?: [number, number, number, number] | undefined;
}

export interface Sysml2CadPort {
  name: string;
  port: {
    feature: string;
    offsetPosition?: [number, number, number] | undefined;
  };
}

export interface Sysml2CadComponent {
  name: string;
  cad: {
    uri: string;
    position?: [number, number, number] | undefined;
    rotation?: [number, number, number] | undefined;
    scale?: [number, number, number] | undefined;
  };
  proceduralMesh: Sysml2ProceduralMeshData;
  shapeType: "box" | "cylinder";
  dimensions: [number, number, number];
  mass?: number | undefined;
  partType?: string | undefined;
  ports: Sysml2CadPort[];
  dynamicBindings: unknown[];
}

// ── Procedural Triangle Mesh Generators ──────────────────────────────────────

/**
 * Generates a watertight, outward-facing triangulated box centered at the origin
 * with extents `(sx, sy, sz)` along `(X, Y, Z)`.
 */
export function buildProceduralBoxMesh(
  sx: number,
  sy: number,
  sz: number,
  color: [number, number, number, number] = [0.28, 0.56, 0.82, 1.0],
): Sysml2ProceduralMeshData {
  const hx = Math.max(1e-3, Math.abs(sx)) * 0.5;
  const hy = Math.max(1e-3, Math.abs(sy)) * 0.5;
  const hz = Math.max(1e-3, Math.abs(sz)) * 0.5;

  const faces: Array<{ n: [number, number, number]; corners: [number, number, number][] }> = [
    // +X
    {
      n: [1, 0, 0],
      corners: [
        [hx, -hy, hz],
        [hx, -hy, -hz],
        [hx, hy, -hz],
        [hx, hy, hz],
      ],
    },
    // -X
    {
      n: [-1, 0, 0],
      corners: [
        [-hx, -hy, -hz],
        [-hx, -hy, hz],
        [-hx, hy, hz],
        [-hx, hy, -hz],
      ],
    },
    // +Y
    {
      n: [0, 1, 0],
      corners: [
        [-hx, hy, hz],
        [hx, hy, hz],
        [hx, hy, -hz],
        [-hx, hy, -hz],
      ],
    },
    // -Y
    {
      n: [0, -1, 0],
      corners: [
        [-hx, -hy, -hz],
        [hx, -hy, -hz],
        [hx, -hy, hz],
        [-hx, -hy, hz],
      ],
    },
    // +Z
    {
      n: [0, 0, 1],
      corners: [
        [-hx, -hy, hz],
        [hx, -hy, hz],
        [hx, hy, hz],
        [-hx, hy, hz],
      ],
    },
    // -Z
    {
      n: [0, 0, -1],
      corners: [
        [hx, -hy, -hz],
        [-hx, -hy, -hz],
        [-hx, hy, -hz],
        [hx, hy, -hz],
      ],
    },
  ];

  const vertices: number[] = [];
  const normals: number[] = [];
  const indices: number[] = [];

  for (let f = 0; f < faces.length; f++) {
    const face = faces[f]!;
    const base = f * 4;
    for (const c of face.corners) {
      vertices.push(c[0], c[1], c[2]);
      normals.push(face.n[0], face.n[1], face.n[2]);
    }
    indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
  }

  return { vertices, indices, normals, color };
}

/**
 * Generates a watertight triangulated cylinder aligned with the Y-axis,
 * centered at the origin with given `radius` and `height`.
 */
export function buildProceduralCylinderMesh(
  radius: number,
  height: number,
  color: [number, number, number, number] = [0.35, 0.65, 0.78, 1.0],
  segments = 24,
): Sysml2ProceduralMeshData {
  const r = Math.max(1e-3, Math.abs(radius));
  const hy = Math.max(1e-3, Math.abs(height)) * 0.5;
  const segs = Math.max(8, Math.floor(segments));

  const vertices: number[] = [];
  const normals: number[] = [];
  const indices: number[] = [];

  // Side surface
  for (let i = 0; i <= segs; i++) {
    const theta = (i / segs) * Math.PI * 2;
    const cx = Math.cos(theta);
    const cz = Math.sin(theta);
    vertices.push(r * cx, -hy, r * cz);
    normals.push(cx, 0, cz);
    vertices.push(r * cx, hy, r * cz);
    normals.push(cx, 0, cz);
  }
  for (let i = 0; i < segs; i++) {
    const b0 = i * 2;
    const t0 = b0 + 1;
    const b1 = b0 + 2;
    const t1 = b0 + 3;
    indices.push(b0, b1, t1, b0, t1, t0);
  }

  // Top cap (+Y)
  const topCenterIdx = vertices.length / 3;
  vertices.push(0, hy, 0);
  normals.push(0, 1, 0);
  const topRingStart = vertices.length / 3;
  for (let i = 0; i <= segs; i++) {
    const theta = (i / segs) * Math.PI * 2;
    vertices.push(r * Math.cos(theta), hy, r * Math.sin(theta));
    normals.push(0, 1, 0);
  }
  for (let i = 0; i < segs; i++) {
    indices.push(topCenterIdx, topRingStart + i + 1, topRingStart + i);
  }

  // Bottom cap (-Y)
  const botCenterIdx = vertices.length / 3;
  vertices.push(0, -hy, 0);
  normals.push(0, -1, 0);
  const botRingStart = vertices.length / 3;
  for (let i = 0; i <= segs; i++) {
    const theta = (i / segs) * Math.PI * 2;
    vertices.push(r * Math.cos(theta), -hy, r * Math.sin(theta));
    normals.push(0, -1, 0);
  }
  for (let i = 0; i < segs; i++) {
    indices.push(botCenterIdx, botRingStart + i, botRingStart + i + 1);
  }

  return { vertices, indices, normals, color };
}

// ── Spatial Attribute Extraction Helpers ─────────────────────────────────────

interface SpatialAttrs {
  length?: number | undefined;
  width?: number | undefined;
  height?: number | undefined;
  radius?: number | undefined;
  mass?: number | undefined;
  x?: number | undefined;
  y?: number | undefined;
  z?: number | undefined;
  rotation?: [number, number, number] | undefined;
  shapeHint?: "box" | "cylinder" | undefined;
  ports: string[];
}

interface ExtractedPartNode {
  name: string;
  kind: "def" | "usage";
  typeName?: string | undefined;
  attrs: SpatialAttrs;
  children: ExtractedPartNode[];
}

const SUBSYSTEM_PALETTE: ReadonlyArray<[number, number, number, number]> = [
  [0.24, 0.54, 0.84, 1.0], // Steel blue
  [0.2, 0.68, 0.58, 1.0], // Teal
  [0.86, 0.56, 0.22, 1.0], // Amber
  [0.54, 0.44, 0.78, 1.0], // Indigo
  [0.78, 0.36, 0.4, 1.0], // Terracotta
  [0.36, 0.68, 0.38, 1.0], // Sage green
  [0.64, 0.52, 0.38, 1.0], // Warm bronze
  [0.32, 0.64, 0.76, 1.0], // Slate cyan
];

function unitToMetersScale(unitRaw?: string): number {
  if (!unitRaw) return 1.0;
  const u = unitRaw
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "");
  switch (u) {
    case "mm":
    case "millimeter":
    case "millimeters":
      return 0.001;
    case "cm":
    case "centimeter":
    case "centimeters":
      return 0.01;
    case "dm":
      return 0.1;
    case "m":
    case "meter":
    case "meters":
      return 1.0;
    case "km":
      return 1000.0;
    case "in":
    case "inch":
    case "inches":
      return 0.0254;
    case "ft":
    case "foot":
    case "feet":
      return 0.3048;
    default:
      return 1.0;
  }
}

function unitToKilogramsScale(unitRaw?: string): number {
  if (!unitRaw) return 1.0;
  const u = unitRaw
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "");
  switch (u) {
    case "mg":
      return 1e-6;
    case "g":
    case "gram":
    case "grams":
      return 0.001;
    case "kg":
    case "kilogram":
    case "kilograms":
      return 1.0;
    case "t":
    case "tonne":
    case "tonnes":
      return 1000.0;
    case "lb":
    case "lbs":
      return 0.45359237;
    default:
      return 1.0;
  }
}

function parseNumericWithUnit(exprText: string, isMass = false): number | undefined {
  const m = exprText.match(/([+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?)\s*(?:\[\s*([A-Za-z_]+)\s*\])?/);
  if (!m) return undefined;
  const val = Number(m[1]);
  if (Number.isNaN(val)) return undefined;
  const scale = isMass ? unitToKilogramsScale(m[2]) : unitToMetersScale(m[2]);
  return val * scale;
}

function parseVector3WithUnit(exprText: string): [number, number, number] | undefined {
  // Matches `(x, y, z)` or `[x, y, z]` with optional trailing `[unit]`
  const vecMatch = exprText.match(
    /[([]\s*([+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?)\s*,\s*([+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?)\s*,\s*([+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?)\s*[)\]]\s*(?:\[\s*([A-Za-z_]+)\s*\])?/,
  );
  if (!vecMatch) return undefined;
  const x = Number(vecMatch[1]);
  const y = Number(vecMatch[2]);
  const z = Number(vecMatch[3]);
  if (Number.isNaN(x) || Number.isNaN(y) || Number.isNaN(z)) return undefined;
  const scale = unitToMetersScale(vecMatch[4]);
  return [x * scale, y * scale, z * scale];
}

function applyAttributeToSpatial(attrs: SpatialAttrs, rawName: string, rawValue: string): void {
  const key = rawName.trim().toLowerCase().replace(/^.*::/, "").replace(/^.*\./, "");
  const valText = rawValue.trim();
  if (!key || !valText) return;

  if (key === "boundingbox" || key === "bbox" || key === "dimensions" || key === "size" || key === "extents") {
    const vec = parseVector3WithUnit(valText);
    if (vec) {
      attrs.length = Math.abs(vec[0]);
      attrs.width = Math.abs(vec[1]);
      attrs.height = Math.abs(vec[2]);
      return;
    }
  }

  if (key === "position" || key === "origin" || key === "center" || key === "location" || key === "pos") {
    const vec = parseVector3WithUnit(valText);
    if (vec) {
      attrs.x = vec[0];
      attrs.y = vec[1];
      attrs.z = vec[2];
      return;
    }
  }

  if (key === "rotation" || key === "orientation" || key === "euler") {
    const vec = parseVector3WithUnit(valText);
    if (vec) {
      attrs.rotation = vec;
      return;
    }
  }

  if (key === "shape" || key === "geometry" || key === "geometrytype") {
    const lowerVal = valText.toLowerCase();
    if (lowerVal.includes("cyl")) attrs.shapeHint = "cylinder";
    else if (lowerVal.includes("box") || lowerVal.includes("cube")) attrs.shapeHint = "box";
    return;
  }

  if (key === "mass" || key === "m" || key === "weight") {
    const num = parseNumericWithUnit(valText, true);
    if (num !== undefined && num >= 0) attrs.mass = num;
    return;
  }

  const num = parseNumericWithUnit(valText, false);
  if (num === undefined) return;

  switch (key) {
    case "length":
    case "len":
    case "dx":
    case "sizex":
    case "xsize":
    case "depth":
      attrs.length = Math.abs(num);
      break;
    case "width":
    case "dy":
    case "sizey":
    case "ysize":
    case "span":
      attrs.width = Math.abs(num);
      break;
    case "height":
    case "dz":
    case "sizez":
    case "zsize":
    case "thickness":
      attrs.height = Math.abs(num);
      break;
    case "radius":
    case "r":
    case "outerradius":
      attrs.radius = Math.abs(num);
      attrs.shapeHint = "cylinder";
      break;
    case "diameter":
    case "d":
    case "outerdiameter":
      attrs.radius = Math.abs(num) * 0.5;
      attrs.shapeHint = "cylinder";
      break;
    case "x":
    case "posx":
    case "positionx":
    case "originx":
      attrs.x = num;
      break;
    case "y":
    case "posy":
    case "positiony":
    case "originy":
      attrs.y = num;
      break;
    case "z":
    case "posz":
    case "positionz":
    case "originz":
      attrs.z = num;
      break;
  }
}

// ── Native CST Walker ────────────────────────────────────────────────────────

function getNodeChildren(node: SysmlCstNode): SysmlCstNode[] {
  if (Array.isArray(node.children) && node.children.length > 0) return node.children;
  const out: SysmlCstNode[] = [];
  if (typeof node.childCount === "number" && typeof node.child === "function") {
    for (let i = 0; i < node.childCount; i++) {
      const ch = node.child(i);
      if (ch) out.push(ch);
    }
  }
  return out;
}

function extractNameAndTypeFromPartHeader(node: SysmlCstNode): { name: string; typeName?: string | undefined } {
  const leaves = collectCstLeaves(node);
  let i = 0;
  // Skip leading modifiers & `part` / `def` keywords
  while (
    i < leaves.length &&
    [
      "public",
      "private",
      "protected",
      "abstract",
      "variation",
      "ref",
      "readonly",
      "derived",
      "in",
      "out",
      "inout",
      "part",
      "def",
    ].includes(leaves[i]!.text)
  ) {
    i++;
  }
  // Optional short name `<short>`
  if (leaves[i]?.text === "<") {
    while (i < leaves.length && leaves[i]!.text !== ">") i++;
    if (leaves[i]?.text === ">") i++;
  }

  let name = "";
  if (i < leaves.length && /^[A-Za-z_'][A-Za-z0-9_']*$/.test(leaves[i]!.text)) {
    name = leaves[i]!.text.replace(/^'|'$/g, "");
    i++;
  }

  let typeName: string | undefined;
  while (i < leaves.length && leaves[i]!.text !== "{" && leaves[i]!.text !== ";") {
    const tok = leaves[i]!.text;
    if (tok === ":" || tok === ":>" || tok === "defined" || tok === "typed") {
      if (tok === "typed" && leaves[i + 1]?.text === "by") i++;
      if (tok === "defined" && leaves[i + 1]?.text === "by") i++;
      i++;
      const segs: string[] = [];
      while (i < leaves.length && (/^[A-Za-z_][A-Za-z0-9_]*$/.test(leaves[i]!.text) || leaves[i]!.text === "::")) {
        segs.push(leaves[i]!.text);
        i++;
      }
      if (segs.length > 0) {
        typeName = segs.join("").replace(/^.*::/, "");
      }
      break;
    }
    i++;
  }

  return { name, typeName };
}

function extractAttributeAssignmentFromNode(node: SysmlCstNode): { name: string; value: string } | null {
  const text = (node.text || "").trim();
  if (!text) return null;
  // Strip outer braces/semicolon and match `... <name> (: Type)? (= | := | default) <expr>`
  const eqMatch = text.match(
    /(?:attribute\s+|redefines\s+|:>>\s*)?([A-Za-z_][A-Za-z0-9_]*)\s*(?::[^=;:=]+?)?(?::=|=|\bdefault\b)\s*([^;{}]+)/,
  );
  if (eqMatch && eqMatch[1] && eqMatch[2]) {
    return { name: eqMatch[1], value: eqMatch[2].trim() };
  }
  return null;
}

function extractPortNameFromNode(node: SysmlCstNode): string | null {
  const leaves = collectCstLeaves(node);
  const portIdx = leaves.findIndex((l) => l.text === "port");
  if (portIdx !== -1 && leaves[portIdx + 1] && /^[A-Za-z_][A-Za-z0-9_]*$/.test(leaves[portIdx + 1]!.text)) {
    return leaves[portIdx + 1]!.text;
  }
  return null;
}

function walkCstForParts(
  node: SysmlCstNode,
  currentPart: ExtractedPartNode | null,
  topLevelParts: ExtractedPartNode[],
  partDefs: Map<string, ExtractedPartNode>,
): void {
  const t = node.type;

  if (t === "PartDefinition" || t === "PartUsage") {
    const { name, typeName } = extractNameAndTypeFromPartHeader(node);
    const partName = name || `Part_${topLevelParts.length + partDefs.size + 1}`;
    const partNode: ExtractedPartNode = {
      name: partName,
      kind: t === "PartDefinition" ? "def" : "usage",
      typeName,
      attrs: { ports: [] },
      children: [],
    };

    if (t === "PartDefinition") {
      partDefs.set(partName, partNode);
    } else if (currentPart) {
      currentPart.children.push(partNode);
    } else {
      topLevelParts.push(partNode);
    }

    for (const child of getNodeChildren(node)) {
      walkCstForParts(child, partNode, topLevelParts, partDefs);
    }
    return;
  }

  if (
    currentPart &&
    (t === "AttributeUsage" || t === "FeatureValue" || t === "DefaultReferenceUsage" || t === "ReferenceUsage")
  ) {
    const kv = extractAttributeAssignmentFromNode(node);
    if (kv) {
      applyAttributeToSpatial(currentPart.attrs, kv.name, kv.value);
    }
    // Check if an AttributeUsage itself holds nested sub-attributes (e.g. `attribute bbox { attribute length = 2; }`)
    for (const child of getNodeChildren(node)) {
      if (child.type === "AttributeUsage" || child.type === "DefaultReferenceUsage") {
        const subKv = extractAttributeAssignmentFromNode(child);
        if (subKv) applyAttributeToSpatial(currentPart.attrs, subKv.name, subKv.value);
      }
    }
    return;
  }

  if (currentPart && t === "PortUsage") {
    const portName = extractPortNameFromNode(node);
    if (portName && !currentPart.attrs.ports.includes(portName)) {
      currentPart.attrs.ports.push(portName);
    }
    return;
  }

  for (const child of getNodeChildren(node)) {
    walkCstForParts(child, currentPart, topLevelParts, partDefs);
  }
}

// ── Fallback Lightweight Scanner (when WASM parser is unavailable) ───────────

function scanPartsFallback(source: string): {
  topLevelParts: ExtractedPartNode[];
  partDefs: Map<string, ExtractedPartNode>;
} {
  const topLevelParts: ExtractedPartNode[] = [];
  const partDefs = new Map<string, ExtractedPartNode>();
  const cleaned = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");

  const stack: Array<{ node: ExtractedPartNode | null; braceDepth: number }> = [];
  const lines = cleaned.split(/\r?\n/);
  let depth = 0;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;

    const currentPart = [...stack].reverse().find((s) => s.node !== null)?.node ?? null;
    const partMatch = line.match(
      /^(?:(?:public|private|protected|abstract|variation|ref)\s+)*part\s+(def\s+)?([A-Za-z_][A-Za-z0-9_]*)(?:\s*(?::|:>|defined\s+by|typed\s+by)\s*([A-Za-z_][A-Za-z0-9_:]*))?/,
    );

    if (partMatch) {
      const isDef = Boolean(partMatch[1]);
      const name = partMatch[2]!;
      const typeName = partMatch[3]?.replace(/^.*::/, "");
      const partNode: ExtractedPartNode = {
        name,
        kind: isDef ? "def" : "usage",
        typeName,
        attrs: { ports: [] },
        children: [],
      };
      if (isDef) {
        partDefs.set(name, partNode);
      } else if (currentPart) {
        currentPart.children.push(partNode);
      } else {
        topLevelParts.push(partNode);
      }
      if (line.includes("{") && !line.includes("}")) {
        depth++;
        stack.push({ node: partNode, braceDepth: depth });
        continue;
      }
    } else if (currentPart) {
      const portMatch = line.match(/^port\s+([A-Za-z_][A-Za-z0-9_]*)/);
      if (portMatch && portMatch[1]) {
        if (!currentPart.attrs.ports.includes(portMatch[1])) {
          currentPart.attrs.ports.push(portMatch[1]);
        }
      } else {
        const attrMatch = line.match(
          /^(?:(?:attribute|redefines|:>>)\s+)+([A-Za-z_][A-Za-z0-9_]*)\s*(?::[^=;:=]+?)?(?::=|=|\bdefault\b)\s*([^;{}]+)/,
        );
        if (attrMatch && attrMatch[1] && attrMatch[2]) {
          applyAttributeToSpatial(currentPart.attrs, attrMatch[1], attrMatch[2]);
        }
      }
    }

    const opens = (line.match(/\{/g) ?? []).length;
    const closes = (line.match(/\}/g) ?? []).length;
    for (let k = 0; k < opens; k++) {
      depth++;
      stack.push({ node: null, braceDepth: depth });
    }
    for (let k = 0; k < closes; k++) {
      while (stack.length > 0 && stack[stack.length - 1]!.braceDepth >= depth) {
        stack.pop();
      }
      depth = Math.max(0, depth - 1);
    }
  }

  return { topLevelParts, partDefs };
}

// ── Geometry Synthesis & Layout ──────────────────────────────────────────────

function mergeSpatialAttrs(base: SpatialAttrs | undefined, override: SpatialAttrs): SpatialAttrs {
  if (!base) return { ...override, ports: [...override.ports] };
  const ports = [...base.ports];
  for (const p of override.ports) {
    if (!ports.includes(p)) ports.push(p);
  }
  return {
    length: override.length ?? base.length,
    width: override.width ?? base.width,
    height: override.height ?? base.height,
    radius: override.radius ?? base.radius,
    mass: override.mass ?? base.mass,
    x: override.x ?? base.x,
    y: override.y ?? base.y,
    z: override.z ?? base.z,
    rotation: override.rotation ?? base.rotation,
    shapeHint: override.shapeHint ?? base.shapeHint,
    ports,
  };
}

function buildPortsForComponent(portNames: readonly string[], sx: number, sy: number, sz: number): Sysml2CadPort[] {
  if (portNames.length === 0) return [];
  const halfX = sx * 0.5;
  const halfZ = sz * 0.5;
  return portNames.map((pName, idx) => {
    const side = idx % 4;
    const tier = Math.floor(idx / 4);
    const yOff = (tier - 0) * Math.min(0.25, sy * 0.25);
    const offsetPosition: [number, number, number] =
      side === 0
        ? [halfX, yOff, 0]
        : side === 1
          ? [-halfX, yOff, 0]
          : side === 2
            ? [0, yOff, halfZ]
            : [0, yOff, -halfZ];
    return {
      name: pName,
      port: {
        feature: pName,
        offsetPosition,
      },
    };
  });
}

/**
 * Extracts SysML v2 parts (`part def` and `part` hierarchies) and their spatial/geometry
 * attributes (`length`, `width`, `height`, `radius`, `diameter`, `boundingBox`, `mass`,
 * `position`, `x`, `y`, `z`, `rotation`, and `port` attachments) into 3D `CadComponent`-compatible
 * descriptors backed by clean procedural box and cylinder meshes.
 */
export function extractSysml2CadComponents(source: string): Sysml2CadComponent[] {
  if (!source || !source.trim()) return [];

  let topLevelParts: ExtractedPartNode[] = [];
  let partDefs = new Map<string, ExtractedPartNode>();

  const root = parseSysmlSource(source);
  if (root) {
    walkCstForParts(root, null, topLevelParts, partDefs);
  } else {
    const scanned = scanPartsFallback(source);
    topLevelParts = scanned.topLevelParts;
    partDefs = scanned.partDefs;
  }

  // Collect concrete renderable items:
  // 1. Expand top-level part usages (and their nested child parts, plus type-defined child parts)
  // 2. Also expand any part defs that contain child part usages (system architectures modeled as `part def Vehicle { part engine; part battery; }`)
  // 3. If no usages exist at all, render the declared `part def`s themselves as arranged blocks.
  interface FlatPartItem {
    name: string;
    typeName?: string | undefined;
    attrs: SpatialAttrs;
    parentOffset?: [number, number, number] | undefined;
  }

  const flatItems: FlatPartItem[] = [];
  const emittedNames = new Set<string>();

  const collectRecursive = (node: ExtractedPartNode, prefix: string, visitedTypes: Set<string>) => {
    const defNode = node.typeName ? partDefs.get(node.typeName) : undefined;
    const effectiveAttrs = mergeSpatialAttrs(defNode?.attrs, node.attrs);
    const qualifiedName = prefix ? `${prefix}.${node.name}` : node.name;

    // Gather child usages from this node and (if not cyclic) its type definition
    const mergedChildren: ExtractedPartNode[] = [...node.children];
    if (defNode && node.typeName && !visitedTypes.has(node.typeName)) {
      const localChildNames = new Set(node.children.map((c) => c.name));
      for (const defChild of defNode.children) {
        if (!localChildNames.has(defChild.name)) {
          mergedChildren.push(defChild);
        }
      }
    }

    const hasExplicitGeom =
      effectiveAttrs.length !== undefined ||
      effectiveAttrs.width !== undefined ||
      effectiveAttrs.height !== undefined ||
      effectiveAttrs.radius !== undefined ||
      effectiveAttrs.mass !== undefined;

    // Emit leaf parts, or container parts that explicitly specify geometry/mass
    if (mergedChildren.length === 0 || hasExplicitGeom) {
      if (!emittedNames.has(qualifiedName)) {
        emittedNames.add(qualifiedName);
        flatItems.push({
          name: qualifiedName,
          typeName: node.typeName ?? (node.kind === "def" ? node.name : undefined),
          attrs: effectiveAttrs,
        });
      }
    }

    if (mergedChildren.length > 0) {
      const nextVisited = new Set(visitedTypes);
      if (node.typeName) nextVisited.add(node.typeName);
      if (node.kind === "def") nextVisited.add(node.name);
      for (const ch of mergedChildren) {
        collectRecursive(ch, qualifiedName, nextVisited);
      }
    }
  };

  if (topLevelParts.length > 0) {
    for (const part of topLevelParts) {
      collectRecursive(part, "", new Set());
    }
  } else {
    // Check if any part def is a composite assembly (has child part usages)
    const compositeDefs = [...partDefs.values()].filter((d) => d.children.length > 0);
    if (compositeDefs.length > 0) {
      // Find root composite defs (those not exclusively instantiated as children of another composite)
      const childReferencedTypes = new Set<string>();
      for (const d of compositeDefs) {
        for (const ch of d.children) {
          if (ch.typeName) childReferencedTypes.add(ch.typeName);
        }
      }
      const rootComposites = compositeDefs.filter((d) => !childReferencedTypes.has(d.name));
      const roots = rootComposites.length > 0 ? rootComposites : compositeDefs;
      for (const rootDef of roots) {
        collectRecursive(rootDef, "", new Set());
      }
    } else {
      // Standalone `part def` declarations with no usages -> render each def as a block
      for (const defNode of partDefs.values()) {
        collectRecursive(defNode, "", new Set());
      }
    }
  }

  if (flatItems.length === 0) return [];

  // Auto-layout grid parameters for components without explicit x/y/z coordinates
  const autoItems = flatItems.filter(
    (it) => it.attrs.x === undefined && it.attrs.y === undefined && it.attrs.z === undefined,
  );
  const gridCols = Math.max(1, Math.ceil(Math.sqrt(autoItems.length)));
  let autoIdx = 0;

  const components: Sysml2CadComponent[] = [];

  for (let i = 0; i < flatItems.length; i++) {
    const item = flatItems[i]!;
    const a = item.attrs;
    const isCylinder = a.shapeHint === "cylinder" || a.radius !== undefined;

    // Determine dimensions (meters)
    const massScale = a.mass !== undefined && a.mass > 0 ? Math.max(0.35, Math.min(3.0, Math.cbrt(a.mass / 50))) : 1.0;

    let sx: number;
    let sy: number;
    let sz: number;
    let mesh: Sysml2ProceduralMeshData;
    const color = SUBSYSTEM_PALETTE[i % SUBSYSTEM_PALETTE.length]!;

    if (isCylinder) {
      const r = a.radius ?? (a.width !== undefined ? a.width * 0.5 : 0.4 * massScale);
      const h = a.height ?? a.length ?? Math.max(0.6, r * 2.5);
      sx = r * 2;
      sy = h;
      sz = r * 2;
      mesh = buildProceduralCylinderMesh(r, h, color);
    } else {
      sx = a.length ?? 1.2 * massScale;
      sy = a.height ?? 0.8 * massScale;
      sz = a.width ?? 1.0 * massScale;
      mesh = buildProceduralBoxMesh(sx, sy, sz, color);
    }

    let px: number;
    let py: number;
    let pz: number;
    if (a.x !== undefined || a.y !== undefined || a.z !== undefined) {
      px = a.x ?? 0;
      py = a.y ?? sy * 0.5;
      pz = a.z ?? 0;
    } else {
      const col = autoIdx % gridCols;
      const row = Math.floor(autoIdx / gridCols);
      const pitch = Math.max(sx, sz, 1.5) * 1.65;
      px = (col - (gridCols - 1) * 0.5) * pitch;
      py = sy * 0.5;
      pz = row * pitch;
      autoIdx++;
    }

    const ports = buildPortsForComponent(a.ports, sx, sy, sz);

    components.push({
      name: item.name,
      cad: {
        uri: `sysml2://part/${encodeURIComponent(item.name)}`,
        position: [px, py, pz],
        ...(a.rotation ? { rotation: a.rotation } : {}),
        scale: [1, 1, 1],
      },
      proceduralMesh: mesh,
      shapeType: isCylinder ? "cylinder" : "box",
      dimensions: [sx, sy, sz],
      ...(a.mass !== undefined ? { mass: a.mass } : {}),
      ...(item.typeName ? { partType: item.typeName } : {}),
      ports,
      dynamicBindings: [],
    });
  }

  return components;
}
