// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Zero-dependency XML entity escaping and unescaping helpers.
 */

/**
 * Escapes XML special characters (`&`, `<`, `>`, `"`, `'`) into named XML entities.
 */
export function escapeXml(str: string): string {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

/**
 * Unescapes standard named XML entities (`&lt;`, `&gt;`, `&quot;`, `&apos;`, `&amp;`) back to characters.
 */
export function unescapeXml(str: string): string {
  return str
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}
