// SPDX-License-Identifier: AGPL-3.0-or-later

/** Maximum `.fmu` archive size accepted by drag-and-drop (50 MB). */
export const MAX_FMU_DROP_BYTES = 50 * 1024 * 1024;

/** Maximum text/source file size accepted by drag-and-drop (5 MB). */
export const MAX_TEXT_DROP_BYTES = 5 * 1024 * 1024;

/**
 * Returns true if the dropped file has an `.fmu` extension.
 */
export function isBinaryFmuFile(file: Pick<File, "name">): boolean {
  return file.name.trim().toLowerCase().endsWith(".fmu");
}

/**
 * Encode a `Uint8Array` into a base64 string using chunked conversion so
 * multi-megabyte `.fmu` archives do not overflow `Function.prototype.apply` argument limits.
 */
export function uint8ArrayToBase64(bytes: Uint8Array): string {
  const chunkSize = 0x8000;
  const chunks: string[] = [];
  for (let i = 0; i < bytes.length; i += chunkSize) {
    chunks.push(String.fromCharCode(...bytes.subarray(i, i + chunkSize)));
  }
  return btoa(chunks.join(""));
}

/**
 * Strip Modelica `//` line comments, `/* ... *\/` block comments, and `"..."` string literals
 * so keyword matching only inspects active code tokens.
 */
function stripModelicaCommentsAndStrings(source: string): string {
  let out = "";
  let i = 0;
  const n = source.length;
  while (i < n) {
    const ch = source[i]!;
    const next = i + 1 < n ? source[i + 1] : "";
    if (ch === "/" && next === "/") {
      i += 2;
      while (i < n && source[i] !== "\n") i++;
      out += "\n";
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i + 1 < n && !(source[i] === "*" && source[i + 1] === "/")) {
        if (source[i] === "\n") out += "\n";
        i++;
      }
      i += 2;
      out += " ";
      continue;
    }
    if (ch === '"') {
      i++;
      while (i < n) {
        if (source[i] === "\\" && i + 1 < n) {
          i += 2;
          continue;
        }
        if (source[i] === '"') {
          i++;
          break;
        }
        i++;
      }
      out += ' "" ';
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

/**
 * Extract the primary droppable `model` or `block` class name from a Modelica source file
 * (including any `within <Pkg>;` prefix). Returns `null` if the file only defines non-component
 * classes (`package`, `connector`, `record`, `function`, `type`) or no class at all.
 */
export function extractModelicaDroppableClass(source: string): { className: string; kind: "model" | "block" } | null {
  if (!source) return null;
  const cleaned = stripModelicaCommentsAndStrings(source);

  const withinMatch = cleaned.match(/\bwithin\s+([A-Za-z_][A-Za-z0-9_.]*)\s*;/);
  const withinPkg = withinMatch?.[1]?.trim();

  // Match the first model/block declaration (ignoring package, connector, record, function, type)
  const declRe = /\b(?:(?:encapsulated|partial)\s+)*(model|block)\s+([A-Za-z_][A-Za-z0-9_]*)\b/g;
  const match = declRe.exec(cleaned);
  if (!match) return null;

  const kind = match[1] as "model" | "block";
  const ident = match[2]!;
  return {
    className: withinPkg ? `${withinPkg}.${ident}` : ident,
    kind,
  };
}
