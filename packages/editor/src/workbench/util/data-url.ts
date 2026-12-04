// SPDX-License-Identifier: AGPL-3.0-or-later

import { parse } from "media-typer";
import { inflateRaw } from "pako";
import type { DataUrl } from "parse-data-url";

const MODELICA_CONTENT_TYPE = "text/x-modelica";

function decodeBase64ToUint8Array(base64: string): Uint8Array {
  if (typeof globalThis.atob === "function") {
    const binary = globalThis.atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
  }
  return new Uint8Array(Buffer.from(base64, "base64"));
}

/**
 * Decodes a Parsed `data:` URL without pulling `@modelscript/dsl/utils` (and its
 * heavyweight `@modelscript/dsl` compiler graph) onto the editor main thread.
 */
export function decodeDataUrl(dataUrl: DataUrl | null): [string, string | null] {
  if (!dataUrl) return ["", null];
  const mediaType = parse(dataUrl.contentType);
  const fullType = `${mediaType.type}/${mediaType.subtype}`;
  const contentType = fullType === MODELICA_CONTENT_TYPE ? MODELICA_CONTENT_TYPE : null;
  if (dataUrl.base64 || mediaType.suffix === "zip") {
    const bytes = decodeBase64ToUint8Array(dataUrl.data);
    const decoded = mediaType.suffix === "zip" ? inflateRaw(bytes) : bytes;
    return [new TextDecoder(dataUrl.charset).decode(decoded), contentType];
  }
  return [dataUrl.data, contentType];
}
