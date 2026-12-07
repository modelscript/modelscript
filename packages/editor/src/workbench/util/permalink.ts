// SPDX-License-Identifier: AGPL-3.0-or-later

import { deflate, Inflate } from "pako";
import parseDataUrl from "parse-data-url";

const MAX_ENCODED_PAYLOAD_LENGTH = 2 * 1024 * 1024; // 2 MB
const MAX_DECODED_PAYLOAD_LENGTH = 5 * 1024 * 1024; // 5 MB
const UNSAFE_OBJECT_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export interface CompressedEditorPayload {
  v?: number | undefined;
  lang?: string | undefined;
  dialect?: string | undefined;
  code: string;
  files?: Record<string, string> | undefined;
  activeFile?: string | undefined;
  title?: string | undefined;
  view?: string | undefined;
  anchor?:
    | {
        elementId?: string | undefined;
        kind?: string | undefined;
        line?: number | undefined;
        column?: number | undefined;
      }
    | undefined;
  params?: Record<string, number> | undefined;
  sim?:
    | {
        startTime?: number | undefined;
        stopTime?: number | undefined;
        stepSize?: number | undefined;
        tolerance?: number | undefined;
        variables?: string[] | undefined;
      }
    | undefined;
  camera?:
    | {
        position?: [number, number, number] | undefined;
        target?: [number, number, number] | undefined;
      }
    | undefined;
  isMultiFile?: boolean | undefined;
  artifactId?: string | number | undefined;
  diagramType?: string | undefined;
  dependencies?: Array<{ name: string; version: string; [key: string]: unknown }> | undefined;
}

/**
 * Resolves a server-side short-link editor ID (?editor=<id>) from /api/v1/editor-snippets/:id.
 */
export async function resolveEditorShortlink(
  snippetId: string,
  options?: { fallbackDialect?: string | null; fallbackTitle?: string | null; fallbackView?: string | null },
): Promise<CompressedEditorPayload | null> {
  if (!snippetId) return null;
  try {
    const res = await fetch(`/api/v1/editor-snippets/${encodeURIComponent(snippetId)}`);
    if (!res.ok) return null;
    const data = await res.json();
    const filesMap =
      data?.files && typeof data.files === "object" && !Array.isArray(data.files)
        ? (data.files as Record<string, string>)
        : data?.payload?.files && typeof data.payload.files === "object" && !Array.isArray(data.payload.files)
          ? (data.payload.files as Record<string, string>)
          : undefined;
    const firstFileCode = filesMap ? Object.values(filesMap)[0] : undefined;
    const code = typeof data?.code === "string" ? data.code : typeof firstFileCode === "string" ? firstFileCode : "";
    if (!code) return null;
    const detectedLang = data.dialect || data?.payload?.lang || options?.fallbackDialect || "modelica";
    const resolvedTitle = data.title || data?.payload?.title || options?.fallbackTitle || "Shared Engineering Model";
    return {
      ...(data.payload || {}),
      v: 1,
      lang: detectedLang,
      dialect: detectedLang,
      code,
      ...(filesMap ? { files: filesMap, isMultiFile: Object.keys(filesMap).length > 1 } : {}),
      title: resolvedTitle,
      view: data.view || data?.payload?.view || options?.fallbackView || "diagram",
    };
  } catch {
    return null;
  }
}

/**
 * Compresses a Editor payload into a URL-safe Base64 string.
 */
export function compressEditorPayload(payload: CompressedEditorPayload): string {
  const normalized: CompressedEditorPayload = {
    v: payload.v ?? 1,
    ...payload,
    lang: payload.lang ?? payload.dialect ?? "modelica",
  };
  const jsonStr = JSON.stringify(normalized);
  const compressed = deflate(jsonStr);
  let binary = "";
  const len = compressed.length;
  for (let i = 0; i < len; i++) {
    binary += String.fromCharCode(compressed[i]!);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export const encodeEditorPermalink = compressEditorPayload;

/**
 * Decompresses a URL-safe Base64 string into a Editor payload.
 * Also handles backward compatibility with raw #modelica= and #data: URLs.
 */
export function decompressEditorPayload(rawHash: string): CompressedEditorPayload | null {
  if (!rawHash || rawHash.length > MAX_ENCODED_PAYLOAD_LENGTH) return null;
  const cleaned = rawHash.startsWith("#") ? rawHash.slice(1) : rawHash;

  // 1. Check for modern compressed payload prefix #m=...
  if (cleaned.startsWith("m=")) {
    try {
      const token = cleaned.slice(2);
      if (!token || token.length > MAX_ENCODED_PAYLOAD_LENGTH) {
        return null;
      }
      let base64 = token.replace(/-/g, "+").replace(/_/g, "/");
      while (base64.length % 4) {
        base64 += "=";
      }
      const binary = atob(base64);
      if (binary.length > MAX_ENCODED_PAYLOAD_LENGTH) {
        return null;
      }
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) {
        bytes[i] = binary.charCodeAt(i);
      }

      // Stream-inflate with incremental size tracking to reject decompression bombs early
      const inflator = new Inflate({ chunkSize: 65536 });
      const decoder = new TextDecoder();
      const chunks: string[] = [];
      let totalInflatedLength = 0;
      inflator.onData = (chunk: Uint8Array) => {
        totalInflatedLength += chunk.byteLength;
        if (totalInflatedLength > MAX_DECODED_PAYLOAD_LENGTH) {
          throw new Error(`Decompressed payload exceeds maximum allowed length (${MAX_DECODED_PAYLOAD_LENGTH})`);
        }
        chunks.push(decoder.decode(chunk, { stream: true }));
      };

      const ok = inflator.push(bytes, true);
      if (!ok || inflator.err) {
        throw new Error(inflator.msg || `Inflate failed with error code ${inflator.err}`);
      }
      const trailing = decoder.decode();
      if (trailing) {
        chunks.push(trailing);
      }

      const decompressed = chunks.join("");
      const parsed = JSON.parse(decompressed);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        if (parsed.v !== undefined && (typeof parsed.v !== "number" || !Number.isFinite(parsed.v) || parsed.v > 1)) {
          return null;
        }
        let filesMap: Record<string, string> | undefined;
        if (parsed.files !== undefined) {
          if (!parsed.files || typeof parsed.files !== "object" || Array.isArray(parsed.files)) {
            return null;
          }
          filesMap = {};
          for (const [fileName, fileContent] of Object.entries(parsed.files as Record<string, unknown>)) {
            if (typeof fileContent !== "string") {
              return null;
            }
            if (!UNSAFE_OBJECT_KEYS.has(fileName)) {
              filesMap[fileName] = fileContent;
            }
          }
        }
        const activeFile =
          typeof parsed.activeFile === "string" &&
          filesMap &&
          Object.prototype.hasOwnProperty.call(filesMap, parsed.activeFile)
            ? parsed.activeFile
            : filesMap
              ? Object.keys(filesMap)[0]
              : undefined;
        const resolvedCode =
          typeof parsed.code === "string" ? parsed.code : activeFile && filesMap ? filesMap[activeFile] : undefined;
        if (typeof resolvedCode === "string") {
          const resolvedDialect = parsed.dialect ?? parsed.lang ?? "modelica";
          return {
            ...parsed,
            code: resolvedCode,
            ...(filesMap ? { files: filesMap } : {}),
            ...(activeFile ? { activeFile } : {}),
            lang: parsed.lang ?? resolvedDialect,
            dialect: resolvedDialect,
          } as CompressedEditorPayload;
        }
      }
    } catch (err) {
      console.warn("Failed to decompress Editor payload:", err);
    }
  }

  // 2. Backward compatibility with legacy #modelica=...
  if (cleaned.startsWith("modelica=")) {
    try {
      const code = decodeURIComponent(cleaned.slice(9));
      if (code.length > MAX_DECODED_PAYLOAD_LENGTH) return null;
      return {
        v: 1,
        lang: "modelica",
        dialect: "modelica",
        code,
      };
    } catch (err) {
      console.warn("Failed to decode legacy #modelica URL:", err);
    }
  }

  // 3. Backward compatibility with parseDataUrl
  if (cleaned.startsWith("data:")) {
    try {
      const dataUrl = parseDataUrl(cleaned);
      if (dataUrl && dataUrl.data && dataUrl.data.length <= MAX_DECODED_PAYLOAD_LENGTH) {
        return {
          v: 1,
          lang: "modelica",
          dialect: "modelica",
          code: dataUrl.data,
        };
      }
    } catch (err) {
      console.warn("Failed to parse data URL:", err);
    }
  }

  // 4. Support #<dialect>=<encoded> for any supported dialect
  const dialectMatch = /^([a-z0-9_-]+)=([\s\S]+)$/i.exec(cleaned);
  if (dialectMatch && dialectMatch[1] && dialectMatch[1].toLowerCase() !== "m") {
    try {
      const dialect = dialectMatch[1].toLowerCase();
      const code = decodeURIComponent(dialectMatch[2]!);
      if (code.length > MAX_DECODED_PAYLOAD_LENGTH) return null;
      return {
        v: 1,
        lang: dialect,
        dialect,
        code,
      };
    } catch (err) {
      console.warn("Failed to decode #%s URL:", dialectMatch[1], err);
    }
  }

  return null;
}

function sanitizeEmbedIframeSrc(rawSrc: string): string {
  const trimmed = rawSrc.trim();
  if (trimmed.startsWith("/") && !trimmed.startsWith("//")) {
    return trimmed;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === "https:" || parsed.protocol === "http:") {
      return trimmed;
    }
  } catch {
    // Reject malformed or non-http(s) URLs
  }
  return "about:blank";
}

/**
 * Wraps a compressed `/embed/editor` (or editor/sketch) URL inside a self-contained
 * full-viewport HTML page with an interactive `<iframe>`.
 */
export function buildEditorEmbedHtmlPage(options: { embedSrc: string; title?: string | undefined }): string {
  const safeTitle = (options.title || "ModelScript Model").replace(/[<>&"]/g, "");
  const validatedSrc = sanitizeEmbedIframeSrc(options.embedSrc);
  const safeSrc = validatedSrc
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${safeTitle} — ModelScript Embed</title>
  <style>
    html, body { margin: 0; padding: 0; width: 100%; height: 100%; overflow: hidden; background: #0d1117; }
    iframe { border: 0; width: 100%; height: 100%; display: block; }
  </style>
</head>
<body>
  <iframe src="${safeSrc}" title="${safeTitle}" sandbox="allow-scripts allow-same-origin allow-forms allow-downloads allow-popups" allow="clipboard-write; xr-spatial-tracking; fullscreen" loading="eager"></iframe>
</body>
</html>`;
}
