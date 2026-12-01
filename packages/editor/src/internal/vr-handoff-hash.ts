// SPDX-License-Identifier: AGPL-3.0-or-later

/** Maximum encoded base64url hash character length accepted when decoding `#vrBoard=`. */
export const MAX_VR_BOARD_HASH_CHARS = 2 * 1024 * 1024;

/**
 * Decodes a UTF-8 base64url string (with optional padding), returning `null`
 * if the input is malformed, oversized, or contains invalid UTF-8 sequences.
 */
export function decodeUtf8Base64Url(encoded: string, maxChars: number = MAX_VR_BOARD_HASH_CHARS): string | null {
  if (!encoded || typeof encoded !== "string") return null;
  const trimmed = encoded.trim();
  if (!trimmed || trimmed.length > maxChars) return null;
  if (!/^[A-Za-z0-9\-_]+={0,2}$/.test(trimmed)) return null;

  const base64 = trimmed.replace(/-/g, "+").replace(/_/g, "/");
  const padLen = (4 - (base64.length % 4)) % 4;
  const padded = base64 + "=".repeat(padLen);

  try {
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

/**
 * Extracts and decodes the raw `.mscanvas` JSON string from a URL hash fragment
 * (`#vrBoard=...` or a full URL containing `#vrBoard=...`).
 */
export function decodeVrBoardJsonFromHash(hash: string, maxChars: number = MAX_VR_BOARD_HASH_CHARS): string | null {
  if (!hash || typeof hash !== "string") return null;

  const hashIdx = hash.indexOf("#");
  const fragment = (hashIdx >= 0 ? hash.slice(hashIdx + 1) : hash).trim();
  if (!fragment) return null;

  const params = new URLSearchParams(fragment);
  const encoded = params.get("vrBoard");
  if (!encoded) return null;

  return decodeUtf8Base64Url(encoded, maxChars);
}
