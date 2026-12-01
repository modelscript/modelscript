// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/cad — Pure POSIX path utilities (Browser + Worker + Node safe).
 */

/** Normalizes a POSIX or Windows path into canonical forward-slash POSIX form. */
export function normalizePosixPath(rawPath: string): string {
  const clean = rawPath
    .trim()
    .replace(/^["']|["']$/g, "")
    .replace(/\\/g, "/");
  const isAbs = clean.startsWith("/");
  const segments: string[] = [];
  for (const part of clean.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (segments.length > 0 && segments[segments.length - 1] !== "..") {
        segments.pop();
      } else if (!isAbs) {
        segments.push("..");
      }
      continue;
    }
    segments.push(part);
  }
  const joined = segments.join("/");
  return isAbs ? `/${joined}` : joined;
}

/** Returns the parent directory of a POSIX path (empty string if none). */
export function dirnamePosix(filePath: string): string {
  const norm = normalizePosixPath(filePath);
  const idx = norm.lastIndexOf("/");
  if (idx < 0) return "";
  if (idx === 0) return "/";
  return norm.slice(0, idx);
}

/** Returns the final path component of a POSIX path. */
export function basenamePosix(filePath: string): string {
  const norm = normalizePosixPath(filePath);
  const idx = norm.lastIndexOf("/");
  return idx >= 0 ? norm.slice(idx + 1) : norm;
}

/** Returns the filename without its last extension. */
export function stemPosix(filePath: string): string {
  const base = basenamePosix(filePath);
  const dot = base.lastIndexOf(".");
  return dot > 0 ? base.slice(0, dot) : base;
}

/** Joins path segments and normalizes the result as a POSIX path. */
export function joinPosix(...parts: string[]): string {
  return normalizePosixPath(parts.filter((p) => p.length > 0).join("/"));
}

/** Computes a relative POSIX path from `fromDir` to `toFile`. */
export function relativePosix(fromDir: string, toFile: string): string {
  const fromNorm = normalizePosixPath(fromDir);
  const toNorm = normalizePosixPath(toFile);
  if (!fromNorm || fromNorm === ".") return toNorm;

  const fromSegs = fromNorm.split("/").filter(Boolean);
  const toSegs = toNorm.split("/").filter(Boolean);
  let common = 0;
  while (common < fromSegs.length && common < toSegs.length && fromSegs[common] === toSegs[common]) {
    common++;
  }
  const ups = Array(fromSegs.length - common).fill("..");
  const rest = toSegs.slice(common);
  const rel = [...ups, ...rest].join("/");
  return rel || ".";
}
