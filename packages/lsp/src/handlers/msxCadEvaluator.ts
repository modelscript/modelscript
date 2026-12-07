// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Live `.msx` / `.modelscript` Direct B-Rep & Parametric Sketch CAD Evaluator.
 *
 * Evaluates top-level `.msx` CAD declarations (`sketch`, `extrude`, `cut`,
 * `revolve`, `box`, `cylinder`, `sphere`, `torus`, `fillet`, `chamfer`, `shell`,
 * `offsetFace`, `deleteFaces`, `sweep`, `loft`, `linearPattern`, `circularPattern`,
 * `union`, `subtract`, `intersect`, `translate`, `rotate`, `scale`) directly from
 * the WASM GLR CST into `CadComponent[]` with precomputed `BrepSubShapeTopology`.
 */

import type { Solid, Vec3 } from "@modelscript/cad";
import * as cad from "@modelscript/cad";
import {
  extractModelScriptFeatureTimeline,
  ModelScriptCompiler,
  unwrapNode,
  type ModelScriptCstNode,
} from "@modelscript/modelscript";

let sharedCompilerPromise: Promise<ModelScriptCompiler> | null = null;

async function getSharedCompiler(): Promise<ModelScriptCompiler> {
  if (!sharedCompilerPromise) {
    sharedCompilerPromise = (async () => {
      const c = new ModelScriptCompiler();
      await c.init();
      return c;
    })();
  }
  return sharedCompilerPromise;
}

interface SketchValue {
  readonly __msxKind: "sketch";
  readonly plane: string;
  readonly profile: [number, number][];
}

function isSolidValue(v: unknown): v is Solid {
  return Boolean(v && typeof v === "object" && "kind" in v && typeof (v as { kind: unknown }).kind === "string");
}

function isSketchValue(v: unknown): v is SketchValue {
  return Boolean(v && typeof v === "object" && (v as { __msxKind?: unknown }).__msxKind === "sketch");
}

function toVec2Array(v: unknown): [number, number][] {
  if (!Array.isArray(v)) return [];
  const out: [number, number][] = [];
  for (const item of v) {
    if (Array.isArray(item) && item.length >= 2) {
      out.push([Number(item[0]) || 0, Number(item[1]) || 0]);
    }
  }
  return out;
}

function toVec3(v: unknown, fallback: Vec3 = [0, 0, 0]): Vec3 {
  if (!Array.isArray(v) || v.length < 3) return fallback;
  return [Number(v[0]) || 0, Number(v[1]) || 0, Number(v[2]) || 0];
}

function toVec3Array(v: unknown): Vec3[] {
  if (!Array.isArray(v)) return [];
  return v.filter((item): item is unknown[] => Array.isArray(item) && item.length >= 3).map((item) => toVec3(item));
}

function toStringArray(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  return v.map((x) => String(x));
}

function parseStringLiteral(raw: string): string {
  const t = raw.trim();
  if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) {
    return t.slice(1, -1).replace(/\\"/g, '"').replace(/\\'/g, "'");
  }
  return t;
}

function evaluateExpr(node: ModelScriptCstNode | null, env: Map<string, unknown>): unknown {
  const u = unwrapNode(node);
  if (!u) return undefined;

  if (u.type === "NUMBER") {
    return Number.parseFloat(u.text);
  }
  if (u.type === "STRING") {
    return parseStringLiteral(u.text);
  }
  if (u.type === "BOOLEAN") {
    return u.text.trim() === "true";
  }
  if (u.type === "IDENTIFIER") {
    const name = u.text.trim();
    if (env.has(name)) return env.get(name);
    if (name === "XY" || name === "XZ" || name === "YZ") return name;
    if (name === "X") return [1, 0, 0];
    if (name === "Y") return [0, 1, 0];
    if (name === "Z") return [0, 0, 1];
    return undefined;
  }

  if (u.type === "ArrayLiteral") {
    const arr: unknown[] = [];
    for (let i = 0; i < u.childCount; i++) {
      const ch = u.child(i);
      if (!ch || ch.type === "[" || ch.type === "]" || ch.type === ",") continue;
      arr.push(evaluateExpr(ch, env));
    }
    return arr;
  }

  if (u.type === "ObjectLiteral") {
    const obj: Record<string, unknown> = {};
    for (let i = 0; i < u.childCount; i++) {
      const ch = u.child(i);
      if (!ch || ch.type !== "ObjectField") continue;
      const key = ch.childForFieldName("key");
      const val = ch.childForFieldName("value");
      const shorthand = ch.childForFieldName("shorthand");
      if (key && val) {
        obj[key.text.trim()] = evaluateExpr(val, env);
      } else if (shorthand) {
        const k = shorthand.text.trim();
        obj[k] = env.get(k);
      }
    }
    return obj;
  }

  if (u.type === "UnaryExpression") {
    const op = u.childForFieldName("operator")?.text.trim();
    const val = evaluateExpr(u.childForFieldName("operand"), env);
    if (typeof val === "number") {
      if (op === "-") return -val;
      if (op === "+") return val;
    }
    if (op === "!" && typeof val === "boolean") return !val;
    return val;
  }

  if (u.type === "BinaryExpression") {
    const op = u.childForFieldName("operator")?.text.trim();
    const l = evaluateExpr(u.childForFieldName("left"), env);
    const r = evaluateExpr(u.childForFieldName("right"), env);
    if (typeof l === "number" && typeof r === "number") {
      if (op === "+") return l + r;
      if (op === "-") return l - r;
      if (op === "*") return l * r;
      if (op === "/") return r !== 0 ? l / r : 0;
      if (op === "%") return r !== 0 ? l % r : 0;
      if (op === "<") return l < r;
      if (op === "<=") return l <= r;
      if (op === ">") return l > r;
      if (op === ">=") return l >= r;
      if (op === "==") return l === r;
      if (op === "!=") return l !== r;
    }
    return undefined;
  }

  if (u.type === "PostfixExpression") {
    const callee = u.childForFieldName("callee");
    if (!callee) return undefined;
    const fnName = callee.text.trim();
    const argList = u.childForFieldName("arguments");
    const positional: unknown[] = [];
    const named: Record<string, unknown> = {};

    if (argList) {
      for (let i = 0; i < argList.childCount; i++) {
        const ch = argList.child(i);
        if (!ch || ch.type !== "Argument") continue;
        const aName = ch.childForFieldName("name");
        const aVal = ch.childForFieldName("value");
        const evalVal = evaluateExpr(aVal, env);
        if (aName) {
          named[aName.text.trim()] = evalVal;
        } else {
          positional.push(evalVal);
        }
      }
    }

    return invokeCadBuiltin(fnName, positional, named);
  }

  return undefined;
}

function invokeCadBuiltin(fn: string, pos: unknown[], named: Record<string, unknown>): unknown {
  const num = (v: unknown, fallback: number): number => (typeof v === "number" && Number.isFinite(v) ? v : fallback);

  switch (fn) {
    case "sketch": {
      const plane = String(named["plane"] ?? named["face"] ?? pos[0] ?? "XY");
      const rawProfile = named["profile"] ??
        pos[1] ?? [
          [0, 0],
          [20, 0],
          [20, 20],
          [0, 20],
        ];
      return {
        __msxKind: "sketch",
        plane,
        profile: toVec2Array(rawProfile),
      } satisfies SketchValue;
    }

    case "box": {
      const width = num(named["width"] ?? pos[0], 20);
      const height = num(named["height"] ?? pos[1], width);
      const depth = num(named["depth"] ?? pos[2], height);
      return cad.box({ width, height, depth });
    }

    case "cylinder": {
      const radius = num(named["radius"] ?? pos[0], 10);
      const height = num(named["height"] ?? pos[1], 20);
      return cad.cylinder({ radius, height });
    }

    case "sphere": {
      const radius = num(named["radius"] ?? pos[0], 10);
      return cad.sphere({ radius });
    }

    case "torus": {
      const major = num(named["major"] ?? pos[0], 15);
      const minor = num(named["minor"] ?? pos[1], 4);
      return cad.torus({ major, minor });
    }

    case "extrude": {
      const src = named["sketch"] ?? named["profile"] ?? pos[0];
      const depth = num(named["depth"] ?? named["height"] ?? pos[1], 10);
      const poly = isSketchValue(src) ? src.profile : toVec2Array(src);
      if (poly.length < 3) return undefined;
      const extruded = cad.linearExtrude(poly, depth, {
        mode: named["mode"] ? (String(named["mode"]) as "new" | "add" | "remove" | "intersect") : undefined,
        symmetric: Boolean(named["symmetric"]),
        draftAngleDeg: named["draftAngleDeg"] !== undefined ? num(named["draftAngleDeg"], 0) : undefined,
      });
      const baseTarget = named["target"] ?? named["base"];
      if (isSolidValue(baseTarget)) {
        if (extruded.mode === "remove") return cad.subtract(baseTarget, extruded);
        if (extruded.mode === "intersect") return cad.intersect(baseTarget, extruded);
        if (extruded.mode === "add") return cad.union(baseTarget, extruded);
      }
      return extruded;
    }

    case "cut": {
      const base = named["target"] ?? named["solid"] ?? pos[0];
      const toolSrc = named["sketch"] ?? named["tool"] ?? pos[1];
      const depth = num(named["depth"] ?? pos[2], 10);
      if (!isSolidValue(base)) return undefined;
      if (isSolidValue(toolSrc)) return cad.subtract(base, toolSrc);
      const poly = isSketchValue(toolSrc) ? toolSrc.profile : toVec2Array(toolSrc);
      if (poly.length < 3) return base;
      const toolExtrude = cad.linearExtrude(poly, depth);
      return cad.subtract(base, toolExtrude);
    }

    case "revolve": {
      const src = named["sketch"] ?? named["profile"] ?? pos[0];
      const angle = num(named["angle"] ?? pos[1], 360);
      const poly = isSketchValue(src) ? src.profile : toVec2Array(src);
      if (poly.length < 3) return undefined;
      return cad.revolve(poly, angle);
    }

    case "fillet": {
      const child = named["solid"] ?? pos[0];
      if (!isSolidValue(child)) return undefined;
      const edgesRaw = named["edges"] ?? (Array.isArray(pos[1]) ? pos[1] : undefined);
      const radius = num(named["radius"] ?? (Array.isArray(pos[1]) ? pos[2] : pos[1]), 2);
      return cad.fillet(child, radius, edgesRaw ? toStringArray(edgesRaw) : undefined);
    }

    case "chamfer": {
      const child = named["solid"] ?? pos[0];
      if (!isSolidValue(child)) return undefined;
      const edgesRaw = named["edges"] ?? (Array.isArray(pos[1]) ? pos[1] : undefined);
      const dist = num(named["distance"] ?? (Array.isArray(pos[1]) ? pos[2] : pos[1]), 1.5);
      return cad.chamfer(child, dist, edgesRaw ? toStringArray(edgesRaw) : undefined);
    }

    case "shell": {
      const child = named["solid"] ?? pos[0];
      if (!isSolidValue(child)) return undefined;
      const thickness = num(named["thickness"] ?? pos[1], 2);
      const openFaces = named["openFaces"] ?? pos[2];
      return cad.shell(child, thickness, openFaces ? toStringArray(openFaces) : undefined);
    }

    case "offsetFace": {
      const child = named["solid"] ?? pos[0];
      if (!isSolidValue(child)) return undefined;
      const faces = toStringArray(named["faces"] ?? pos[1] ?? ["face_0"]);
      const distance = num(named["distance"] ?? pos[2], 5);
      return cad.offsetFace(child, faces, distance);
    }

    case "deleteFaces": {
      const child = named["solid"] ?? pos[0];
      if (!isSolidValue(child)) return undefined;
      const faces = toStringArray(named["faces"] ?? pos[1] ?? ["face_0"]);
      return cad.deleteFaces(child, faces);
    }

    case "sweep": {
      const prof = toVec2Array(named["profile"] ?? pos[0]);
      const path = toVec3Array(named["path"] ?? pos[1]);
      if (prof.length < 3 || path.length < 2) return undefined;
      return cad.sweep(prof, path);
    }

    case "loft": {
      const rawSections = (named["sections"] ?? pos[0]) as Array<{ z?: number; polygon?: unknown }> | undefined;
      if (!Array.isArray(rawSections) || rawSections.length < 2) return undefined;
      const sections = rawSections
        .map((s) => ({ z: Number(s?.z ?? 0), polygon: toVec2Array(s?.polygon) }))
        .filter((s) => s.polygon.length >= 3);
      if (sections.length < 2) return undefined;
      return cad.loft(sections);
    }

    case "linearPattern": {
      const child = named["solid"] ?? pos[0];
      if (!isSolidValue(child)) return undefined;
      const axis = toVec3(named["axis"] ?? pos[1], [1, 0, 0]);
      const spacing = num(named["spacing"] ?? pos[2], 25);
      const count = Math.max(1, Math.floor(num(named["count"] ?? pos[3], 3)));
      return cad.linearPattern(child, axis, spacing, count);
    }

    case "circularPattern": {
      const child = named["solid"] ?? pos[0];
      if (!isSolidValue(child)) return undefined;
      const axis = toVec3(named["axis"] ?? pos[1], [0, 0, 1]);
      const count = Math.max(1, Math.floor(num(named["count"] ?? pos[2], 6)));
      const totalAngleDeg = num(named["totalAngleDeg"] ?? pos[3], 360);
      return cad.circularPattern(child, axis, count, totalAngleDeg);
    }

    case "union": {
      const solids = pos.filter(isSolidValue);
      if (solids.length === 0) return undefined;
      return solids.length === 1 ? solids[0] : cad.union(solids[0]!, solids[1]!, ...solids.slice(2));
    }

    case "subtract": {
      const a = pos[0];
      const b = pos[1];
      if (!isSolidValue(a)) return undefined;
      if (!isSolidValue(b)) return a;
      return cad.subtract(a, b);
    }

    case "intersect": {
      const a = pos[0];
      const b = pos[1];
      if (!isSolidValue(a) || !isSolidValue(b)) return undefined;
      return cad.intersect(a, b);
    }

    case "translate": {
      const child = pos[0];
      if (!isSolidValue(child)) return undefined;
      return cad.translate(child, toVec3(named["offset"] ?? pos[1], [0, 0, 0]));
    }

    case "rotate": {
      const child = pos[0];
      if (!isSolidValue(child)) return undefined;
      const axis = toVec3(named["axis"] ?? pos[1], [0, 0, 1]);
      const angle = num(named["angle"] ?? pos[2], 0);
      return cad.rotate(child, axis, angle);
    }

    case "scale": {
      const child = pos[0];
      if (!isSolidValue(child)) return undefined;
      return cad.scale(child, toVec3(named["scale"] ?? pos[1], [1, 1, 1]));
    }

    case "hole": {
      const child = named["solid"] ?? pos[0];
      if (!isSolidValue(child)) return undefined;
      return cad.hole(child, {
        position: toVec3(named["position"] ?? pos[1], [0, 0, 0]),
        diameter: num(named["diameter"] ?? pos[2], 5),
        depth: num(named["depth"] ?? pos[3], 10),
        holeKind: String(named["kind"] ?? "simple") as cad.HoleKind,
        cboreDiameter: named["cboreDiameter"] !== undefined ? num(named["cboreDiameter"], 9) : undefined,
        cboreDepth: named["cboreDepth"] !== undefined ? num(named["cboreDepth"], 3) : undefined,
      });
    }

    case "mirror": {
      const child = named["solid"] ?? pos[0];
      if (!isSolidValue(child)) return undefined;
      const plane = String(named["plane"] ?? pos[1] ?? "YZ") as "XY" | "XZ" | "YZ";
      return cad.mirrorSolid(child, plane, { merge: named["merge"] !== false });
    }

    case "draft": {
      const child = named["solid"] ?? pos[0];
      if (!isSolidValue(child)) return undefined;
      return cad.draft(child, num(named["angleDeg"] ?? pos[1], 3), {
        faces: named["faces"] ? toStringArray(named["faces"]) : undefined,
      });
    }

    case "baseFlange": {
      return cad.sheetMetalBase(
        num(named["width"] ?? pos[0], 40),
        num(named["height"] ?? pos[1], 30),
        num(named["thickness"] ?? pos[2], 2),
        { kFactor: named["kFactor"] !== undefined ? num(named["kFactor"], 0.44) : undefined },
      );
    }

    case "edgeFlange": {
      const child = named["solid"] ?? pos[0];
      if (!isSolidValue(child)) return undefined;
      return cad.sheetMetalFlange(
        child,
        String(named["side"] ?? pos[1] ?? "north") as "north" | "south" | "east" | "west",
        num(named["length"] ?? pos[2], 15),
        {
          angleDeg: num(named["angleDeg"], 90),
          bendRadius: num(named["bendRadius"], 2),
          thickness: num(named["thickness"], 2),
        },
      );
    }

    case "boundarySurface": {
      return cad.boundarySurface(
        toVec3Array(named["u0"] ?? pos[0]),
        toVec3Array(named["u1"] ?? pos[1]),
        toVec3Array(named["v0"] ?? pos[2]),
        toVec3Array(named["v1"] ?? pos[3]),
      );
    }

    case "thicken": {
      const child = named["solid"] ?? pos[0];
      if (!isSolidValue(child)) return undefined;
      return cad.thicken(child, num(named["thickness"] ?? pos[1], 2));
    }

    case "mate": {
      // Mate statements return primary solid passthrough for assembly chain continuity
      return isSolidValue(pos[0]) ? pos[0] : undefined;
    }

    default:
      return undefined;
  }
}

export interface EvaluateMsxCadOptions {
  readonly uri?: string | undefined;
  readonly rollbackIndex?: number | undefined;
  readonly engine?: "manifold" | "occt" | "auto" | undefined;
}

const MAX_EVAL_CACHE = 64;
const evalResultCache = new Map<string, Array<Record<string, unknown>>>();
let sharedOcctWorkerPromise: Promise<cad.CSGWorker | null> | null = null;

async function tryGetOcctWorker(): Promise<cad.CSGWorker | null> {
  if (!sharedOcctWorkerPromise) {
    sharedOcctWorkerPromise = (async () => {
      try {
        const w = new cad.CSGWorker();
        await w.init();
        return w;
      } catch {
        return null;
      }
    })();
  }
  return sharedOcctWorkerPromise;
}

/**
 * Evaluates a `.msx` / `.modelscript` source file into live `CadComponent[]`
 * with indexed `BrepSubShapeTopology` for the 3D CAD viewer.
 */
export async function evaluateModelScriptCadToComponents(
  source: string,
  options?: EvaluateMsxCadOptions,
): Promise<Array<Record<string, unknown>>> {
  if (!source || !source.trim()) return [];
  const engineMode = options?.engine ?? "auto";
  const cacheKey = `${options?.uri ?? ""}\0${options?.rollbackIndex ?? "all"}\0${engineMode}\0${source}`;
  const cached = evalResultCache.get(cacheKey);
  if (cached) {
    evalResultCache.delete(cacheKey);
    evalResultCache.set(cacheKey, cached);
    return cached;
  }
  const compiler = await getSharedCompiler();
  const tree = compiler.parse(source);
  if (!tree?.rootNode) return [];

  try {
    const root = tree.rootNode as ModelScriptCstNode;
    const timeline = extractModelScriptFeatureTimeline(source, root);
    const suppressedOffsets = new Set(timeline.filter((t) => t.suppressed).map((t) => t.startOffset));
    let cutoffOffset = Infinity;
    if (options?.rollbackIndex !== undefined && options.rollbackIndex >= 0 && options.rollbackIndex < timeline.length) {
      cutoffOffset = timeline[options.rollbackIndex]!.endOffset;
    }

    const env = new Map<string, unknown>();
    let lastSolidName: string | null = null;
    let lastSolid: Solid | null = null;
    let lastSpan: { startOffset: number; endOffset: number } | undefined;
    let returnIdent: string | null = null;

    for (let i = 0; i < root.childCount; i++) {
      const stmt = unwrapNode(root.child(i));
      if (!stmt) continue;
      if (stmt.type === "VariableDeclaration") {
        const startOffset = stmt.startIndex ?? 0;
        if (startOffset > cutoffOffset) continue;
        const nameNode = stmt.childForFieldName("name");
        const valNode = stmt.childForFieldName("value");
        if (!nameNode) continue;
        const name = nameNode.text.trim();
        if (suppressedOffsets.has(startOffset)) {
          // Alias downstream solid chain when a modifier/pattern feature is suppressed
          const rhs = unwrapNode(valNode);
          const args = rhs?.childForFieldName("arguments");
          let passthrough: Solid | null = null;
          if (args) {
            for (let a = 0; a < args.childCount; a++) {
              const ch = args.child(a);
              if (!ch || ch.type !== "Argument") continue;
              const candidate = evaluateExpr(ch.childForFieldName("value"), env);
              if (isSolidValue(candidate)) {
                passthrough = candidate;
                break;
              }
            }
          }
          if (passthrough) {
            env.set(name, passthrough);
            lastSolidName = name;
            lastSolid = passthrough;
            lastSpan = { startOffset, endOffset: stmt.endIndex ?? startOffset };
          }
          continue;
        }
        const val = evaluateExpr(valNode, env);
        if (val !== undefined) {
          env.set(name, val);
          if (isSolidValue(val)) {
            lastSolidName = name;
            lastSolid = val;
            lastSpan = { startOffset, endOffset: stmt.endIndex ?? startOffset };
          }
        }
      } else if (stmt.type === "ReturnStatement") {
        const retVal = stmt.childForFieldName("value");
        const retText = retVal?.text.trim();
        if (retText && /^[A-Za-z_][A-Za-z0-9_]*$/.test(retText)) {
          returnIdent = retText;
        } else {
          const evalRet = evaluateExpr(retVal, env);
          if (isSolidValue(evalRet)) {
            lastSolidName = "model";
            lastSolid = evalRet;
            lastSpan = { startOffset: stmt.startIndex ?? 0, endOffset: stmt.endIndex ?? 0 };
          }
        }
      }
    }

    const returnedSolid = returnIdent ? env.get(returnIdent) : undefined;
    const finalSolid = isSolidValue(returnedSolid) ? returnedSolid : lastSolid;
    const finalName = isSolidValue(returnedSolid) && returnIdent ? returnIdent : (lastSolidName ?? "model");

    if (!finalSolid) return [];

    let mesh: cad.ManifoldSurfaceMesh | null = null;
    if (engineMode === "occt") {
      const occt = await tryGetOcctWorker();
      if (occt) {
        try {
          mesh = await occt.evaluateSolidToMeshWithTnp(finalSolid, finalName);
        } catch {
          mesh = null;
        }
      }
    }
    if (!mesh) {
      mesh = cad.ManifoldWorker.evaluateSolid(finalSolid);
    }
    if (!mesh || mesh.vertices.length === 0) return [];
    const baseTopology = mesh.topology ?? cad.extractSubShapeTopologyFromMesh(mesh, finalName);
    const { topology } = cad.assignProvenanceTagsToTopology(baseTopology, finalName);

    const result: Array<Record<string, unknown>> = [
      {
        name: finalName,
        cad: {
          uri: options?.uri
            ? `procedural://msx/${finalName}?uri=${encodeURIComponent(options.uri)}`
            : `procedural://msx/${finalName}`,
          position: [0, 0, 0],
        },
        sourceMetadata: lastSpan
          ? {
              uri: options?.uri,
              startOffset: lastSpan.startOffset,
              endOffset: lastSpan.endOffset,
              parameterName: finalName,
            }
          : undefined,
        proceduralMesh: {
          vertices: Array.from(mesh.vertices),
          indices: Array.from(mesh.indices),
          normals: Array.from(mesh.normals),
          color: [0.32, 0.62, 0.86, 1.0],
          topology,
        },
      },
    ];
    if (evalResultCache.size >= MAX_EVAL_CACHE) {
      const oldest = evalResultCache.keys().next().value;
      if (oldest !== undefined) evalResultCache.delete(oldest);
    }
    evalResultCache.set(cacheKey, result);
    return result;
  } finally {
    (tree as { delete?: () => void }).delete?.();
  }
}
