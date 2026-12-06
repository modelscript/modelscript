// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Gmsh (.msh v2.2 & v4.1 ASCII + .geo Geometry Script) Parser, Serializer,
 * and Mesh Quality Analyzer (aspect ratio, Jacobian/signed area/volume, inverted elements).
 */

export type GmshElementTypeCode = 1 | 2 | 3 | 4 | 5 | 6 | 7 | 15;

export interface GmshPhysicalName {
  dimension: number;
  tag: number;
  name: string;
}

export interface GmshNode {
  tag: number;
  x: number;
  y: number;
  z: number;
}

export interface GmshElement {
  tag: number;
  type: GmshElementTypeCode | number;
  physicalTag: number;
  entityTag: number;
  nodeTags: number[];
}

export interface GmshMesh {
  version: "2.2" | "4.1" | string;
  physicalNames: GmshPhysicalName[];
  nodes: GmshNode[];
  elements: GmshElement[];
}

export interface GmshGeoPoint {
  tag: number;
  x: number;
  y: number;
  z: number;
  lc?: number;
}

export interface GmshGeoLine {
  tag: number;
  startPoint: number;
  endPoint: number;
}

export interface GmshGeoCurveLoop {
  tag: number;
  curves: number[];
}

export interface GmshGeoSurface {
  tag: number;
  loops: number[];
}

export interface GmshGeoPhysicalGroup {
  kind: "Point" | "Curve" | "Surface" | "Volume";
  nameOrTag: string;
  entityTags: number[];
}

export interface GmshGeoModel {
  variables: Record<string, number>;
  points: GmshGeoPoint[];
  lines: GmshGeoLine[];
  curveLoops: GmshGeoCurveLoop[];
  planeSurfaces: GmshGeoSurface[];
  physicalGroups: GmshGeoPhysicalGroup[];
}

export interface GmshQualityReport {
  nodeCount: number;
  elementCount: number;
  countsByType: Record<number, number>;
  minAspectRatio: number;
  maxAspectRatio: number;
  meanAspectRatio: number;
  invertedElementTags: number[];
  physicalGroupTags: number[];
}

export function gmshNodesPerElement(type: number): number {
  switch (type) {
    case 15:
      return 1; // point
    case 1:
      return 2; // line
    case 2:
      return 3; // triangle
    case 3:
      return 4; // quad
    case 4:
      return 4; // tet
    case 5:
      return 8; // hex
    case 6:
      return 6; // prism
    case 7:
      return 5; // pyramid
    default:
      return 0;
  }
}

// ── .msh Parser (v2.2 and v4.1 ASCII) ───────────────────────────────────

export function parseGmshMsh(text: string): GmshMesh {
  const lines = text
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((l) => l.trim());
  const mesh: GmshMesh = {
    version: "4.1",
    physicalNames: [],
    nodes: [],
    elements: [],
  };

  // Map (entityDim, entityTag) -> physicalTag (for v4.1 $Entities)
  const entityPhysical = new Map<string, number>();

  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    if (!line) {
      i++;
      continue;
    }

    if (line === "$MeshFormat") {
      const fmt = (lines[++i] ?? "4.1 0 8").split(/\s+/);
      mesh.version = fmt[0] ?? "4.1";
      while (i < lines.length && lines[i] !== "$EndMeshFormat") i++;
      i++;
      continue;
    }

    if (line === "$PhysicalNames") {
      const count = Number(lines[++i] ?? 0);
      for (let k = 0; k < count && i + 1 < lines.length; k++) {
        const parts = lines[++i]!.split(/\s+/);
        const dim = Number(parts[0]);
        const tag = Number(parts[1]);
        const name = parts.slice(2).join(" ").replace(/^"|"$/g, "");
        mesh.physicalNames.push({ dimension: dim, tag, name });
      }
      while (i < lines.length && lines[i] !== "$EndPhysicalNames") i++;
      i++;
      continue;
    }

    if (line === "$Entities") {
      const counts = (lines[++i] ?? "0 0 0 0").split(/\s+/).map(Number);
      const [nPts = 0, nCurves = 0, nSurfs = 0, nVols = 0] = counts;
      const readEntityBlock = (dim: number, count: number, isPoint: boolean) => {
        for (let k = 0; k < count && i + 1 < lines.length; k++) {
          const toks = lines[++i]!.split(/\s+/);
          const tag = Number(toks[0]);
          const coordEnd = isPoint ? 4 : 7;
          const numPhys = Number(toks[coordEnd] ?? 0);
          if (numPhys > 0) {
            const physTag = Number(toks[coordEnd + 1] ?? 0);
            entityPhysical.set(`${dim}:${tag}`, physTag);
          }
        }
      };
      readEntityBlock(0, nPts, true);
      readEntityBlock(1, nCurves, false);
      readEntityBlock(2, nSurfs, false);
      readEntityBlock(3, nVols, false);
      while (i < lines.length && lines[i] !== "$EndEntities") i++;
      i++;
      continue;
    }

    if (line === "$Nodes") {
      if (mesh.version.startsWith("2")) {
        const count = Number(lines[++i] ?? 0);
        for (let k = 0; k < count && i + 1 < lines.length; k++) {
          const parts = lines[++i]!.split(/\s+/).map(Number);
          mesh.nodes.push({ tag: parts[0]!, x: parts[1]!, y: parts[2]!, z: parts[3]! });
        }
      } else {
        // v4.1: numEntityBlocks numNodes minNodeTag maxNodeTag
        const header = (lines[++i] ?? "0 0 0 0").split(/\s+/).map(Number);
        const numBlocks = header[0] ?? 0;
        for (let b = 0; b < numBlocks && i + 1 < lines.length; b++) {
          const blk = lines[++i]!.split(/\s+/).map(Number);
          const numNodesInBlock = blk[3] ?? 0;
          const tags: number[] = [];
          for (let k = 0; k < numNodesInBlock && i + 1 < lines.length; k++) {
            tags.push(Number(lines[++i]!));
          }
          for (let k = 0; k < numNodesInBlock && i + 1 < lines.length; k++) {
            const xyz = lines[++i]!.split(/\s+/).map(Number);
            mesh.nodes.push({ tag: tags[k]!, x: xyz[0]!, y: xyz[1]!, z: xyz[2]! });
          }
        }
      }
      while (i < lines.length && lines[i] !== "$EndNodes") i++;
      i++;
      continue;
    }

    if (line === "$Elements") {
      if (mesh.version.startsWith("2")) {
        const count = Number(lines[++i] ?? 0);
        for (let k = 0; k < count && i + 1 < lines.length; k++) {
          const parts = lines[++i]!.split(/\s+/).map(Number);
          const tag = parts[0]!;
          const type = parts[1]!;
          const numTags = parts[2] ?? 0;
          const physicalTag = numTags >= 1 ? parts[3]! : 0;
          const entityTag = numTags >= 2 ? parts[4]! : 0;
          const nodeTags = parts.slice(3 + numTags);
          mesh.elements.push({ tag, type, physicalTag, entityTag, nodeTags });
        }
      } else {
        const header = (lines[++i] ?? "0 0 0 0").split(/\s+/).map(Number);
        const numBlocks = header[0] ?? 0;
        for (let b = 0; b < numBlocks && i + 1 < lines.length; b++) {
          const blk = lines[++i]!.split(/\s+/).map(Number);
          const entityDim = blk[0] ?? 0;
          const entityTag = blk[1] ?? 0;
          const type = blk[2] ?? 2;
          const numElems = blk[3] ?? 0;
          const physicalTag = entityPhysical.get(`${entityDim}:${entityTag}`) ?? 0;
          for (let k = 0; k < numElems && i + 1 < lines.length; k++) {
            const parts = lines[++i]!.split(/\s+/).map(Number);
            mesh.elements.push({
              tag: parts[0]!,
              type,
              physicalTag,
              entityTag,
              nodeTags: parts.slice(1),
            });
          }
        }
      }
      while (i < lines.length && lines[i] !== "$EndElements") i++;
      i++;
      continue;
    }

    i++;
  }

  return mesh;
}

// ── .msh Serializer (v2.2 and v4.1) ─────────────────────────────────────

function elementDimension(type: number): number {
  if (type === 15) return 0;
  if (type === 1) return 1;
  if (type === 2 || type === 3) return 2;
  return 3;
}

export function serializeGmshMsh(mesh: GmshMesh, version: "2.2" | "4.1" = "4.1"): string {
  const lines: string[] = [];
  lines.push("$MeshFormat", `${version} 0 8`, "$EndMeshFormat");

  if (mesh.physicalNames.length > 0) {
    lines.push("$PhysicalNames", String(mesh.physicalNames.length));
    for (const pn of mesh.physicalNames) {
      lines.push(`${pn.dimension} ${pn.tag} "${pn.name}"`);
    }
    lines.push("$EndPhysicalNames");
  }

  if (version === "2.2") {
    lines.push("$Nodes", String(mesh.nodes.length));
    for (const n of mesh.nodes) {
      lines.push(`${n.tag} ${n.x} ${n.y} ${n.z}`);
    }
    lines.push("$EndNodes");

    lines.push("$Elements", String(mesh.elements.length));
    for (const el of mesh.elements) {
      lines.push(`${el.tag} ${el.type} 2 ${el.physicalTag} ${el.entityTag} ${el.nodeTags.join(" ")}`);
    }
    lines.push("$EndElements");
  } else {
    // Emit $Entities if any elements have physical tags
    const entityGroups = new Map<string, { dim: number; tag: number; phys: number; elems: GmshElement[] }>();
    for (const el of mesh.elements) {
      const dim = elementDimension(el.type);
      const etag = el.entityTag || 1;
      const key = `${dim}:${etag}:${el.type}`;
      let grp = entityGroups.get(key);
      if (!grp) {
        grp = { dim, tag: etag, phys: el.physicalTag, elems: [] };
        entityGroups.set(key, grp);
      }
      grp.elems.push(el);
    }

    const byDim: [
      Array<{ tag: number; phys: number }>,
      Array<{ tag: number; phys: number }>,
      Array<{ tag: number; phys: number }>,
      Array<{ tag: number; phys: number }>,
    ] = [[], [], [], []];
    const seenEnt = new Set<string>();
    for (const grp of entityGroups.values()) {
      const k = `${grp.dim}:${grp.tag}`;
      if (!seenEnt.has(k)) {
        seenEnt.add(k);
        byDim[grp.dim]!.push({ tag: grp.tag, phys: grp.phys });
      }
    }

    lines.push("$Entities", `${byDim[0].length} ${byDim[1].length} ${byDim[2].length} ${byDim[3].length}`);
    for (const e of byDim[0]) lines.push(`${e.tag} 0 0 0 ${e.phys > 0 ? `1 ${e.phys}` : "0"}`);
    for (let d = 1; d <= 3; d++) {
      for (const e of byDim[d]!) lines.push(`${e.tag} 0 0 0 0 0 0 ${e.phys > 0 ? `1 ${e.phys}` : "0"} 0`);
    }
    lines.push("$EndEntities");

    const minN = mesh.nodes.reduce((m, n) => Math.min(m, n.tag), Infinity);
    const maxN = mesh.nodes.reduce((m, n) => Math.max(m, n.tag), 0);
    lines.push("$Nodes", `1 ${mesh.nodes.length} ${Number.isFinite(minN) ? minN : 0} ${maxN}`);
    if (mesh.nodes.length > 0) {
      lines.push(`3 1 0 ${mesh.nodes.length}`);
      for (const n of mesh.nodes) lines.push(String(n.tag));
      for (const n of mesh.nodes) lines.push(`${n.x} ${n.y} ${n.z}`);
    }
    lines.push("$EndNodes");

    const minE = mesh.elements.reduce((m, e) => Math.min(m, e.tag), Infinity);
    const maxE = mesh.elements.reduce((m, e) => Math.max(m, e.tag), 0);
    lines.push("$Elements", `${entityGroups.size} ${mesh.elements.length} ${Number.isFinite(minE) ? minE : 0} ${maxE}`);
    for (const grp of entityGroups.values()) {
      const elType = grp.elems[0]!.type;
      lines.push(`${grp.dim} ${grp.tag} ${elType} ${grp.elems.length}`);
      for (const el of grp.elems) {
        lines.push(`${el.tag} ${el.nodeTags.join(" ")}`);
      }
    }
    lines.push("$EndElements");
  }

  return lines.join("\n") + "\n";
}

// ── .geo Script Parser ──────────────────────────────────────────────────

function evalSafeArithmetic(expr: string): number | null {
  let pos = 0;
  const skipWs = () => {
    while (pos < expr.length && /\s/.test(expr[pos]!)) pos++;
  };
  const parseExpr = (): number => {
    let left = parseTerm();
    for (;;) {
      skipWs();
      const ch = expr[pos];
      if (ch === "+" || ch === "-") {
        pos++;
        const right = parseTerm();
        left = ch === "+" ? left + right : left - right;
      } else {
        break;
      }
    }
    return left;
  };
  const parseTerm = (): number => {
    let left = parseUnary();
    for (;;) {
      skipWs();
      const ch = expr[pos];
      if (ch === "*" || ch === "/") {
        pos++;
        const right = parseUnary();
        left = ch === "*" ? left * right : left / right;
      } else {
        break;
      }
    }
    return left;
  };
  const parseUnary = (): number => {
    skipWs();
    if (expr[pos] === "+") {
      pos++;
      return parseUnary();
    }
    if (expr[pos] === "-") {
      pos++;
      return -parseUnary();
    }
    return parsePrimary();
  };
  const parsePrimary = (): number => {
    skipWs();
    if (expr[pos] === "(") {
      pos++;
      const val = parseExpr();
      skipWs();
      if (expr[pos] !== ")") return Number.NaN;
      pos++;
      return val;
    }
    const m = /^(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/.exec(expr.slice(pos));
    if (!m) return Number.NaN;
    pos += m[0].length;
    return Number(m[0]);
  };
  const val = parseExpr();
  skipWs();
  return pos === expr.length && Number.isFinite(val) ? val : null;
}

function evalGeoExpr(expr: string, vars: Record<string, number>): number {
  const replaced = expr.replace(/\b[A-Za-z_]\w*\b/g, (id) => (vars[id] !== undefined ? String(vars[id]) : id));
  if (/^[0-9eE.+\-*/()\s]+$/.test(replaced)) {
    const v = evalSafeArithmetic(replaced);
    if (v !== null) return v;
  }
  const n = Number(replaced);
  return Number.isFinite(n) ? n : 0;
}

export function parseGmshGeo(source: string): GmshGeoModel {
  const cleaned = source.replace(/\/\/.*$/gm, "").replace(/\/\*[\s\S]*?\*\//g, "");
  const statements = cleaned
    .split(";")
    .map((s) => s.trim())
    .filter(Boolean);

  const model: GmshGeoModel = {
    variables: {},
    points: [],
    lines: [],
    curveLoops: [],
    planeSurfaces: [],
    physicalGroups: [],
  };

  for (const stmt of statements) {
    let m = /^Point\s*\(\s*(\d+)\s*\)\s*=\s*\{([^}]+)\}$/i.exec(stmt);
    if (m) {
      const args = m[2]!.split(",").map((a) => evalGeoExpr(a.trim(), model.variables));
      model.points.push({
        tag: Number(m[1]),
        x: args[0] ?? 0,
        y: args[1] ?? 0,
        z: args[2] ?? 0,
        ...(args[3] !== undefined ? { lc: args[3] } : {}),
      });
      continue;
    }

    m = /^Line\s*\(\s*(\d+)\s*\)\s*=\s*\{([^}]+)\}$/i.exec(stmt);
    if (m) {
      const args = m[2]!.split(",").map((a) => evalGeoExpr(a.trim(), model.variables));
      model.lines.push({ tag: Number(m[1]), startPoint: args[0] ?? 0, endPoint: args[1] ?? 0 });
      continue;
    }

    m = /^(?:Curve|Line)\s+Loop\s*\(\s*(\d+)\s*\)\s*=\s*\{([^}]+)\}$/i.exec(stmt);
    if (m) {
      const curves = m[2]!.split(",").map((a) => evalGeoExpr(a.trim(), model.variables));
      model.curveLoops.push({ tag: Number(m[1]), curves });
      continue;
    }

    m = /^Plane\s+Surface\s*\(\s*(\d+)\s*\)\s*=\s*\{([^}]+)\}$/i.exec(stmt);
    if (m) {
      const loops = m[2]!.split(",").map((a) => evalGeoExpr(a.trim(), model.variables));
      model.planeSurfaces.push({ tag: Number(m[1]), loops });
      continue;
    }

    m = /^Physical\s+(Point|Curve|Line|Surface|Volume)\s*\(\s*(?:"([^"]+)"|(\d+))\s*\)\s*=\s*\{([^}]+)\}$/i.exec(stmt);
    if (m) {
      const rawKind = m[1]!.toLowerCase();
      const kind: GmshGeoPhysicalGroup["kind"] =
        rawKind === "point" ? "Point" : rawKind === "surface" ? "Surface" : rawKind === "volume" ? "Volume" : "Curve";
      const entityTags = m[4]!.split(",").map((a) => evalGeoExpr(a.trim(), model.variables));
      model.physicalGroups.push({
        kind,
        nameOrTag: m[2] ?? m[3] ?? "",
        entityTags,
      });
      continue;
    }

    m = /^([A-Za-z_]\w*)\s*=\s*(.+)$/.exec(stmt);
    if (m) {
      model.variables[m[1]!] = evalGeoExpr(m[2]!.trim(), model.variables);
    }
  }

  return model;
}

// ── Mesh Quality Analyzer ───────────────────────────────────────────────

export function computeGmshQuality(mesh: GmshMesh): GmshQualityReport {
  const nodeMap = new Map<number, GmshNode>();
  for (const n of mesh.nodes) nodeMap.set(n.tag, n);

  const countsByType: Record<number, number> = {};
  const invertedElementTags: number[] = [];
  const physTags = new Set<number>();

  let minAR = Infinity;
  let maxAR = 0;
  let sumAR = 0;
  let arCount = 0;

  for (const el of mesh.elements) {
    countsByType[el.type] = (countsByType[el.type] ?? 0) + 1;
    if (el.physicalTag > 0) physTags.add(el.physicalTag);

    if (el.type === 2 && el.nodeTags.length >= 3) {
      const n1 = nodeMap.get(el.nodeTags[0]!);
      const n2 = nodeMap.get(el.nodeTags[1]!);
      const n3 = nodeMap.get(el.nodeTags[2]!);
      if (!n1 || !n2 || !n3) continue;

      const ax = n2.x - n1.x;
      const ay = n2.y - n1.y;
      const bx = n3.x - n1.x;
      const by = n3.y - n1.y;
      const signedArea = 0.5 * (ax * by - ay * bx);
      if (signedArea <= 0) invertedElementTags.push(el.tag);

      const a = Math.hypot(ax, ay);
      const b = Math.hypot(n3.x - n2.x, n3.y - n2.y);
      const c = Math.hypot(bx, by);
      const s = 0.5 * (a + b + c);
      const area = Math.abs(signedArea);
      const inRadius = area > 1e-15 ? area / s : 0;
      const maxEdge = Math.max(a, b, c);
      const ar = inRadius > 1e-15 ? maxEdge / (2 * Math.sqrt(3) * inRadius) : Infinity;
      minAR = Math.min(minAR, ar);
      maxAR = Math.max(maxAR, ar);
      if (Number.isFinite(ar)) {
        sumAR += ar;
        arCount++;
      }
    } else if (el.type === 4 && el.nodeTags.length >= 4) {
      const n0 = nodeMap.get(el.nodeTags[0]!);
      const n1 = nodeMap.get(el.nodeTags[1]!);
      const n2 = nodeMap.get(el.nodeTags[2]!);
      const n3 = nodeMap.get(el.nodeTags[3]!);
      if (!n0 || !n1 || !n2 || !n3) continue;

      const ax = n1.x - n0.x;
      const ay = n1.y - n0.y;
      const az = n1.z - n0.z;
      const bx = n2.x - n0.x;
      const by = n2.y - n0.y;
      const bz = n2.z - n0.z;
      const cx = n3.x - n0.x;
      const cy = n3.y - n0.y;
      const cz = n3.z - n0.z;
      const det = ax * (by * cz - bz * cy) - ay * (bx * cz - bz * cx) + az * (bx * cy - by * cx);
      if (det <= 0) invertedElementTags.push(el.tag);
    }
  }

  return {
    nodeCount: mesh.nodes.length,
    elementCount: mesh.elements.length,
    countsByType,
    minAspectRatio: Number.isFinite(minAR) ? minAR : 1,
    maxAspectRatio: maxAR,
    meanAspectRatio: arCount > 0 ? sumAR / arCount : 1,
    invertedElementTags,
    physicalGroupTags: Array.from(physTags).sort((a, b) => a - b),
  };
}
