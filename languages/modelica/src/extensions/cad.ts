// SPDX-License-Identifier: AGPL-3.0-or-later

import type { CadDynamicBinding, ComponentDefaultTransform } from "@modelscript/cad";
import { ROBOT_ARM_RESOURCE_URIS, resolveBuiltinModelicaResource } from "./robot-arm-meshes.js";
import {
  createMslGridSurfaceMesh,
  createMslPipeSurfaceMesh,
  createMslRectangleSurfaceMesh,
  createMslShapeMesh,
  createMslTorusMesh,
  extractArenaVisualizers,
  resolveExternalCadMesh,
  type ExtractArenaVisualizersOptions,
  type ExtractedVisualizerComponent,
  type ProceduralMeshPayload,
  type VisualizerArenaLike,
} from "./visualizers.js";

export {
  ROBOT_ARM_RESOURCE_URIS,
  createMslGridSurfaceMesh,
  createMslPipeSurfaceMesh,
  createMslRectangleSurfaceMesh,
  createMslShapeMesh,
  createMslTorusMesh,
  extractArenaVisualizers,
  resolveBuiltinModelicaResource,
  resolveExternalCadMesh,
  type ExtractArenaVisualizersOptions,
  type ExtractedVisualizerComponent,
  type ProceduralMeshPayload,
};

export type ModelicaCadDynamicBinding =
  CadDynamicBinding | { property: string; variable: string; value?: number | undefined };

export interface VirtualFileSystemLike {
  exists?: ((p: string) => boolean) | undefined;
  stat?:
    | ((p: string) =>
        | {
            isFile?: (() => boolean) | boolean | undefined;
            isDirectory?: (() => boolean) | boolean | undefined;
          }
        | null
        | undefined)
    | undefined;
  read?: ((p: string) => string | undefined) | undefined;
  readBinary?: ((p: string) => Uint8Array | undefined) | undefined;
}

export interface OpenDocumentLike {
  uri: string;
  getText?: (() => string) | undefined;
}

export interface DocumentCollectionLike {
  get?: ((uri: string) => OpenDocumentLike | undefined) | undefined;
  all?: (() => OpenDocumentLike[]) | undefined;
  values?: (() => Iterable<OpenDocumentLike>) | undefined;
}

export interface ModelicaResourceResolverParams {
  openDocuments?: DocumentCollectionLike | undefined;
  fs?: VirtualFileSystemLike | undefined;
  documentUri?: string | undefined;
  packageRoots?: Map<string, string> | undefined;
}

export interface ModelicaCadContextLike {
  fs?: VirtualFileSystemLike | undefined;
  flattenArena?:
    | ((targetClassName: string, targetSymbolId?: number, uri?: string) => VisualizerArenaLike | null | undefined)
    | undefined;
}

export interface ModelicaCadComponent {
  name: string;
  cad: string;
  dynamicBindings: ModelicaCadDynamicBinding[];
  shapeType?: string | undefined;
  defaults?: ComponentDefaultTransform | undefined;
  proceduralMesh?: ProceduralMeshPayload | undefined;
  unresolvedExternalUri?: string | undefined;
}

function stripQueryHash(raw: string): string {
  return (raw.trim().split(/[?#]/)[0] ?? "").trim();
}

function safeDecodeUri(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

function normalizePosixPath(p: string): string {
  const clean = p.replace(/\\/g, "/");
  const driveMatch = /^([A-Za-z]:)(\/.*)?$/.exec(clean);
  const prefix = driveMatch ? driveMatch[1]! : clean.startsWith("/") ? "/" : "";
  const body = driveMatch ? (driveMatch[2] ?? "") : clean.startsWith("/") ? clean.slice(1) : clean;
  const parts: string[] = [];
  for (const seg of body.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      if (parts.length > 0 && parts[parts.length - 1] !== "..") {
        parts.pop();
      } else if (!prefix) {
        parts.push("..");
      }
    } else {
      parts.push(seg);
    }
  }
  return prefix ? `${prefix}${prefix.endsWith("/") ? "" : "/"}${parts.join("/")}` : parts.join("/");
}

export function uriToFsPath(rawUri: string): string {
  let u = safeDecodeUri(stripQueryHash(rawUri)).replace(/\\/g, "/");
  if (/^file:\/\//i.test(u)) {
    u = u.slice("file://".length);
    if (/^\/[A-Za-z]:\//.test(u)) {
      u = u.slice(1);
    }
  } else if (/^memfs:\/\//i.test(u)) {
    u = u.slice("memfs://".length);
    if (!u.startsWith("/")) {
      u = `/${u}`;
    }
  }
  return normalizePosixPath(u);
}

function dirnamePosix(p: string): string {
  const norm = p.replace(/\\/g, "/").replace(/\/+$/, "");
  const idx = norm.lastIndexOf("/");
  if (idx < 0) return ".";
  if (idx === 0) return "/";
  return norm.slice(0, idx);
}

function tryReadFs(
  fs: VirtualFileSystemLike | undefined,
  candidatePath: string,
  isBinaryPreferred: boolean,
): string | Uint8Array | undefined {
  if (!fs || !candidatePath) return undefined;
  const normPath = normalizePosixPath(candidatePath);
  try {
    if (typeof fs.exists === "function") {
      if (!fs.exists(normPath)) return undefined;
    } else if (typeof fs.stat === "function") {
      const st = fs.stat(normPath);
      if (!st) return undefined;
      if (st.isFile !== undefined) {
        const isF = typeof st.isFile === "function" ? st.isFile() : Boolean(st.isFile);
        if (!isF) return undefined;
      }
    }
  } catch {
    return undefined;
  }

  const readText = (): string | undefined => {
    if (typeof fs.read !== "function") return undefined;
    try {
      const res = fs.read(normPath);
      return typeof res === "string" && res.length > 0 ? res : undefined;
    } catch {
      return undefined;
    }
  };
  const readBin = (): Uint8Array | undefined => {
    if (typeof fs.readBinary !== "function") return undefined;
    try {
      const res = fs.readBinary(normPath);
      return res instanceof Uint8Array && res.byteLength > 0 ? res : undefined;
    } catch {
      return undefined;
    }
  };

  return isBinaryPreferred ? (readBin() ?? readText()) : (readText() ?? readBin());
}

/**
 * Creates a unified resource resolver for external CAD assets (`.obj`, `.stl`) referenced
 * via `modelica://`, `file://`, `memfs://`, or relative paths across open LSP documents,
 * physical workspace directories, and mounted VFS libraries (`/lib/<Pkg>/...`).
 */
export function createModelicaResourceResolver(
  params: ModelicaResourceResolverParams,
): (uri: string) => string | Uint8Array | undefined {
  const { openDocuments, fs, documentUri, packageRoots } = params;

  const findOpenDocument = (resourceUri: string): string | undefined => {
    if (!openDocuments) return undefined;
    const direct = openDocuments.get?.(resourceUri)?.getText?.();
    if (direct !== undefined) return direct;
    const cleanReq = stripQueryHash(resourceUri).replace(/\\/g, "/").toLowerCase();
    const baseName = cleanReq.split("/").pop() ?? "";
    const suffixMatch = cleanReq.replace(/^modelica:\/{1,3}[^/]+/i, "");
    const allDocs: OpenDocumentLike[] =
      typeof openDocuments.all === "function" ? openDocuments.all() : Array.from(openDocuments.values?.() ?? []);
    for (const doc of allDocs) {
      const docUriNorm = stripQueryHash(doc.uri || "")
        .replace(/\\/g, "/")
        .toLowerCase();
      if (
        docUriNorm === cleanReq ||
        (suffixMatch && docUriNorm.endsWith(suffixMatch)) ||
        (baseName && (baseName.endsWith(".obj") || baseName.endsWith(".stl")) && docUriNorm.endsWith(`/${baseName}`))
      ) {
        return doc.getText?.();
      }
    }
    return undefined;
  };

  const docDir = documentUri ? dirnamePosix(uriToFsPath(documentUri)) : undefined;

  return (uri: string): string | Uint8Array | undefined => {
    if (!uri) return undefined;

    // 1. Open LSP documents take priority (captures unsaved editor edits)
    const openMatch = findOpenDocument(uri);
    if (openMatch !== undefined) return openMatch;

    if (!fs) return undefined;
    const cleanUri = safeDecodeUri(stripQueryHash(uri)).replace(/\\/g, "/");
    const isBinaryPreferred = cleanUri.toLowerCase().endsWith(".stl");

    // 2. Direct file:// or memfs:// URIs
    if (/^(?:file|memfs):\/\//i.test(cleanUri)) {
      return tryReadFs(fs, uriToFsPath(cleanUri), isBinaryPreferred);
    }

    // 3. modelica://<Package>/<relPath> URIs
    const modelicaMatch = /^modelica:\/{1,3}([^/]+)\/(.+)$/i.exec(cleanUri);
    if (modelicaMatch) {
      const pkg = modelicaMatch[1]!;
      const relPath = modelicaMatch[2]!.replace(/^\/+/, "");

      const candidates: string[] = [];
      if (packageRoots && packageRoots.size > 0) {
        const directRoot = packageRoots.get(pkg);
        if (directRoot) {
          candidates.push(`${directRoot}/${relPath}`);
        } else {
          const pkgLower = pkg.toLowerCase();
          for (const [k, root] of packageRoots.entries()) {
            if (k.toLowerCase() === pkgLower) {
              candidates.push(`${root}/${relPath}`);
              break;
            }
          }
        }
      }

      // Mounted LSP virtual library path (e.g. /lib/Modelica/Resources/...)
      candidates.push(`/lib/${pkg}/${relPath}`);

      // Workspace-relative fallback near the active Modelica document
      if (docDir && docDir !== ".") {
        candidates.push(`${docDir}/${relPath}`);
        candidates.push(`${docDir}/${pkg}/${relPath}`);
        let cur = docDir;
        for (let depth = 0; depth < 3; depth++) {
          const parent = dirnamePosix(cur);
          if (!parent || parent === cur) break;
          candidates.push(`${parent}/${pkg}/${relPath}`);
          candidates.push(`${parent}/${relPath}`);
          cur = parent;
        }
      }

      for (const cand of candidates) {
        const hit = tryReadFs(fs, cand, isBinaryPreferred);
        if (hit !== undefined) return hit;
      }
      return undefined;
    }

    // 4. Relative or bare filesystem paths
    if (!/^[A-Za-z][A-Za-z0-9+.-]*:/.test(cleanUri)) {
      if (cleanUri.startsWith("/") || /^[A-Za-z]:\//.test(cleanUri)) {
        return tryReadFs(fs, cleanUri, isBinaryPreferred);
      }
      if (docDir && docDir !== ".") {
        return tryReadFs(fs, `${docDir}/${cleanUri}`, isBinaryPreferred);
      }
      return tryReadFs(fs, cleanUri, isBinaryPreferred);
    }

    return undefined;
  };
}

/**
 * Extracts standard `Modelica.Mechanics.MultiBody` visualizers (`Shape`, `Vector`, `Surface`)
 * from a Modelica model using linear memory arena flattening.
 *
 * Legacy `annotation(CAD(...))` entries are intentionally ignored so Modelica 3D visualization
 * is driven exclusively by standard Modelica MultiBody components.
 */
export function extractModelicaCadComponents(
  sharedContext: ModelicaCadContextLike | VisualizerArenaLike | null | undefined,
  targetClassName: string,
  targetSymbolId?: number,
  uri?: string,
  options?: ExtractArenaVisualizersOptions,
): ModelicaCadComponent[] {
  if (!sharedContext || !targetClassName) return [];

  const arena: VisualizerArenaLike | null | undefined =
    "flattenArena" in sharedContext && typeof sharedContext.flattenArena === "function"
      ? sharedContext.flattenArena(targetClassName, targetSymbolId, uri)
      : "varCount" in sharedContext
        ? sharedContext
        : null;
  if (!arena) return [];

  const contextFs = "fs" in sharedContext ? sharedContext.fs : undefined;
  const effectiveOptions: ExtractArenaVisualizersOptions | undefined =
    options?.resolveResource || !contextFs
      ? options
      : {
          ...options,
          resolveResource: createModelicaResourceResolver({ fs: contextFs, documentUri: uri }),
        };

  const data: ModelicaCadComponent[] = [];
  const seenNames = new Set<string>();

  // Standard `Modelica.Mechanics.MultiBody.Visualizers` (`Shape`, `Vector`, `Surface`)
  const visualizers = extractArenaVisualizers(arena, effectiveOptions);
  for (const vis of visualizers) {
    if (seenNames.has(vis.name)) continue;
    seenNames.add(vis.name);
    data.push({
      name: vis.name,
      cad: vis.cad,
      shapeType: vis.shapeType,
      dynamicBindings: vis.dynamicBindings,
      defaults: vis.defaults,
      proceduralMesh: vis.proceduralMesh,
      ...(vis.unresolvedExternalUri ? { unresolvedExternalUri: vis.unresolvedExternalUri } : {}),
    });
  }

  return data;
}
