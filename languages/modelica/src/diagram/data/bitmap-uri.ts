// SPDX-License-Identifier: AGPL-3.0-or-later

import type { ModelicaClassInstance } from "../types.js";
import type {
  DataQueryDbLike,
  DataResourceContextLike,
  NodeFsLike,
  NodePathLike,
  NodeProcessLike,
} from "./shared.js";

const bitmapDataUriCache = new Map<string, string | null>();

/**
 * Resolves a `modelica://` URI into a base64 data URI for bitmaps/images.
 */
export function resolveModelicaBitmapUri(uri: string, classInstance?: ModelicaClassInstance): string | null {
  if (!uri) return null;
  if (uri.startsWith("data:")) return uri;
  if (bitmapDataUriCache.has(uri)) return bitmapDataUriCache.get(uri) ?? null;

  let normalizedUri = uri;
  if (
    !normalizedUri.startsWith("modelica://") &&
    !normalizedUri.startsWith("http://") &&
    !normalizedUri.startsWith("https://")
  ) {
    const rawLib = classInstance?.compositeName || classInstance?.name || "";
    const libName = rawLib.split(".")[0];
    if (libName) {
      const cleanRel = uri.startsWith("./") ? uri.slice(2) : uri.startsWith("/") ? uri.slice(1) : uri;
      normalizedUri = `modelica://${libName}/${cleanRel}`;
    }
  }

  if (!normalizedUri.startsWith("modelica://")) {
    bitmapDataUriCache.set(uri, null);
    return null;
  }
  const afterScheme = normalizedUri.slice("modelica://".length);
  const slashIdx = afterScheme.indexOf("/");
  if (slashIdx <= 0) {
    bitmapDataUriCache.set(uri, null);
    return null;
  }
  const libraryName = afterScheme.slice(0, slashIdx);
  const relativePath = afterScheme.slice(slashIdx + 1);

  // 1. Try classInstance.context or classInstance.db?.context
  const db = classInstance?.db as DataQueryDbLike | undefined;
  const ctx = (classInstance?.["context"] as DataResourceContextLike | undefined) ?? db?.context;
  let resolved: string | null = null;
  if (typeof ctx?.resolveURI === "function") {
    resolved = ctx.resolveURI(normalizedUri) ?? null;
    if (resolved && typeof ctx?.fs?.readBinary === "function") {
      try {
        const binary = ctx.fs.readBinary(resolved);
        if (binary && binary.length > 0) {
          const chunks: string[] = [];
          const chunkSize = 8192;
          for (let i = 0; i < binary.length; i += chunkSize) {
            chunks.push(String.fromCharCode(...binary.subarray(i, i + chunkSize)));
          }
          const base64 = btoa(chunks.join(""));
          const ext = (resolved.split(".").pop() || "png").toLowerCase();
          const mime = ext === "svg" ? "image/svg+xml" : ext === "jpg" || ext === "jpeg" ? "image/jpeg" : "image/png";
          const dataUri = `data:${mime};base64,${base64}`;
          bitmapDataUriCache.set(uri, dataUri);
          return dataUri;
        }
      } catch {}
    }
  }

  // 2. Node.js environment resolution fallback (works dynamically without static fs imports)
  try {
    let nodeFs: NodeFsLike | null = null;
    let nodePath: NodePathLike | null = null;
    const nodeProc = (globalThis as { process?: NodeProcessLike }).process;
    if (typeof nodeProc?.getBuiltinModule === "function") {
      nodeFs = (nodeProc.getBuiltinModule("node:fs") as NodeFsLike | undefined) ?? null;
      nodePath = (nodeProc.getBuiltinModule("node:path") as NodePathLike | undefined) ?? null;
    }
    if (nodeFs && nodePath) {
      const candidates: string[] = [];
      if (resolved) {
        candidates.push(resolved);
      }

      if (classInstance?.id && db?.symbol) {
        const sym = db.symbol(classInstance.id);
        if (sym?.resourceId) {
          let dir = nodePath.dirname(sym.resourceId);
          while (dir && dir !== nodePath.dirname(dir)) {
            const base = nodePath.basename(dir);
            if (base === libraryName || base.startsWith(`${libraryName} `) || base.startsWith(`${libraryName}+`)) {
              candidates.push(nodePath.join(dir, relativePath));
              break;
            }
            dir = nodePath.dirname(dir);
          }
        }
      }

      const cwd = nodeProc?.cwd?.();
      const roots: string[] = [];
      if (cwd) {
        roots.push(cwd);
        let curr = cwd;
        while (curr && curr !== nodePath.dirname(curr)) {
          if (
            nodeFs.existsSync(nodePath.join(curr, ".git")) ||
            nodeFs.existsSync(nodePath.join(curr, "nx.json")) ||
            nodeFs.existsSync(nodePath.join(curr, "pnpm-workspace.yaml"))
          ) {
            if (!roots.includes(curr)) roots.push(curr);
            break;
          }
          curr = nodePath.dirname(curr);
        }
      }
      try {
        if (typeof import.meta !== "undefined" && (import.meta as unknown as { dirname?: string }).dirname) {
          let metaCurr = (import.meta as unknown as { dirname?: string }).dirname;
          while (metaCurr && metaCurr !== nodePath.dirname(metaCurr)) {
            if (
              nodeFs.existsSync(nodePath.join(metaCurr, ".git")) ||
              nodeFs.existsSync(nodePath.join(metaCurr, "nx.json")) ||
              nodeFs.existsSync(nodePath.join(metaCurr, "pnpm-workspace.yaml"))
            ) {
              if (!roots.includes(metaCurr)) roots.push(metaCurr);
              break;
            }
            metaCurr = nodePath.dirname(metaCurr);
          }
        }
      } catch {}
      for (const root of roots) {
        candidates.push(nodePath.join(root, "scripts", "msl", `${libraryName} 4.0.0`, relativePath));
        candidates.push(nodePath.join(root, "scripts", "msl", libraryName, relativePath));
        candidates.push(nodePath.join(root, "scripts", libraryName, relativePath));
        candidates.push(nodePath.join(root, "scripts", relativePath));
        candidates.push(nodePath.join(root, ".cache", "test-openipsl", libraryName, relativePath));
        candidates.push(nodePath.join(root, "data", libraryName, relativePath));
        candidates.push(
          nodePath.join(root, "data", "libraries", libraryName, "3.1.0", "extracted", libraryName, relativePath),
        );
        candidates.push(nodePath.join(root, "data", "libraries", libraryName, relativePath));
        // Search across any version directory under data/libraries/<libraryName>/*/extracted/<libraryName>/
        const libDataDir = nodePath.join(root, "data", "libraries", libraryName);
        if (nodeFs.existsSync(libDataDir)) {
          try {
            const versionEntries = nodeFs.readdirSync(libDataDir, { withFileTypes: true });
            for (const vEntry of versionEntries) {
              if (vEntry.isDirectory()) {
                candidates.push(nodePath.join(libDataDir, vEntry.name, "extracted", libraryName, relativePath));
                candidates.push(nodePath.join(libDataDir, vEntry.name, libraryName, relativePath));
                candidates.push(nodePath.join(libDataDir, vEntry.name, relativePath));
              }
            }
          } catch {}
        }
        if (libraryName) {
          const libLower = libraryName.toLowerCase();
          candidates.push(nodePath.join(root, "languages", libLower, "assets", relativePath));
          candidates.push(nodePath.join(root, "languages", libLower, "assets", nodePath.basename(relativePath)));
          candidates.push(nodePath.join(root, "languages", libLower, "assets", "icon-light.png"));
          candidates.push(nodePath.join(root, "languages", libLower, "assets", "icon-dark.png"));
        }
        candidates.push(nodePath.join(root, "languages", "modelica", "assets", relativePath));
        candidates.push(nodePath.join(root, "languages", "modelica", "assets", nodePath.basename(relativePath)));
        candidates.push(nodePath.join(root, "languages", "modelica", "assets", "icon-light.png"));
      }
      const home = nodeProc?.env?.["HOME"];
      if (home) {
        candidates.push(
          nodePath.join(home, ".openmodelica", "libraries", `${libraryName} 4.0.0+maint.om`, relativePath),
        );
        candidates.push(nodePath.join(home, ".openmodelica", "libraries", `${libraryName} 4.0.0`, relativePath));
        candidates.push(nodePath.join(home, ".openmodelica", "libraries", libraryName, relativePath));
      }

      for (const candidate of candidates) {
        if (nodeFs.existsSync(candidate)) {
          const buf = nodeFs.readFileSync(candidate);
          const ext = (candidate.split(".").pop() || "png").toLowerCase();
          const mime = ext === "svg" ? "image/svg+xml" : ext === "jpg" || ext === "jpeg" ? "image/jpeg" : "image/png";
          const dataUri = `data:${mime};base64,${buf.toString("base64")}`;
          bitmapDataUriCache.set(uri, dataUri);
          return dataUri;
        }
      }
    }
  } catch {}

  bitmapDataUriCache.set(uri, null);
  return null;
}
