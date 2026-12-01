// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Escapes XML/SVG reserved characters (`&`, `<`, `>`, `"`, `'`).
 * Returns an empty string for `null` or `undefined`.
 */
export function escapeXml(value: unknown): string {
  if (value === null || value === undefined) return "";
  return String(value).replace(/[<>&'"]/g, (ch) => {
    switch (ch) {
      case "&":
        return "&amp;";
      case "<":
        return "&lt;";
      case ">":
        return "&gt;";
      case '"':
        return "&quot;";
      case "'":
        return "&apos;";
      default:
        return ch;
    }
  });
}
