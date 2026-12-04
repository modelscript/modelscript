// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Strict state-machine HTML tokenizer and allowlist sanitizer for untrusted remote
 * ActivityPub content (posts, summaries, bios).
 * Permits only safe text formatting tags and attributes, strips all event handlers,
 * inline styles, and unsafe tags/schemes without regex backtracking.
 */

const ALLOWED_TAGS = new Set([
  "p",
  "br",
  "a",
  "span",
  "strong",
  "b",
  "em",
  "i",
  "u",
  "s",
  "del",
  "code",
  "pre",
  "blockquote",
  "ul",
  "ol",
  "li",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "hr",
  "sub",
  "sup",
]);

const VOID_TAGS = new Set(["br", "hr"]);

const SUPPRESSED_BLOCK_TAGS = new Set([
  "script",
  "style",
  "iframe",
  "object",
  "embed",
  "applet",
  "svg",
  "math",
  "template",
  "noscript",
  "textarea",
  "title",
  "xmp",
]);

const SAFE_TARGETS = new Set(["_blank", "_self", "_parent", "_top"]);

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  "#39": "'",
  nbsp: " ",
  colon: ":",
  tab: "\t",
  newline: "\n",
};

function decodeHtmlEntities(val: string): string {
  return val
    .replace(/&#x([0-9a-f]+);?/gi, (_, hex: string) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "";
    })
    .replace(/&#([0-9]+);?/g, (_, dec: string) => {
      const code = Number.parseInt(dec, 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "";
    })
    .replace(/&([a-z0-9]+);?/gi, (full, name: string) => {
      const mapped = NAMED_ENTITIES[name.toLowerCase()];
      return mapped !== undefined ? mapped : full;
    });
}

function escapeAttr(val: string): string {
  return val
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function isSafeHrefUrl(rawUrl: string): string | null {
  const decoded = decodeHtmlEntities(rawUrl).trim();
  if (!decoded) return null;
  // eslint-disable-next-line no-control-regex
  const normalized = decoded.replace(/[\u0000-\u0020\u007f]+/g, "");
  if (!normalized) return null;

  // Reject protocol-relative URLs (//evil.example)
  if (normalized.startsWith("//")) {
    return null;
  }

  // Extract potential scheme before any path/query/fragment delimiter
  const delimIdx = normalized.search(/[/?#]/);
  const head = delimIdx === -1 ? normalized : normalized.slice(0, delimIdx);
  const colonIdx = head.indexOf(":");
  if (colonIdx !== -1) {
    const scheme = head.slice(0, colonIdx).toLowerCase();
    if (scheme !== "http" && scheme !== "https" && scheme !== "mailto") {
      return null;
    }
  }

  return decoded;
}

interface ParsedTag {
  isClosing: boolean;
  isSelfClosing: boolean;
  name: string;
  attrs: Array<{ name: string; value: string }>;
  nextIndex: number;
}

function isAsciiWhitespace(ch: string): boolean {
  return ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === "\f";
}

function isTagNameChar(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return (
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    (code >= 48 && code <= 57) ||
    ch === "-" ||
    ch === "_" ||
    ch === ":"
  );
}

function isAttrNameChar(ch: string): boolean {
  return isTagNameChar(ch) || ch === ".";
}

/**
 * Parses an HTML tag starting at `ltIndex` (where `input[ltIndex] === '<'`).
 * Returns null if `<` does not begin a syntactically valid tag.
 */
function parseTagAt(input: string, ltIndex: number): ParsedTag | null {
  const len = input.length;
  let i = ltIndex + 1;
  if (i >= len) return null;

  let isClosing = false;
  if (input[i] === "/") {
    isClosing = true;
    i++;
  }

  const nameStart = i;
  if (i >= len || !/[a-zA-Z]/.test(input[i]!)) {
    return null;
  }
  while (i < len && isTagNameChar(input[i]!)) {
    i++;
  }
  const name = input.slice(nameStart, i).toLowerCase();

  const attrs: Array<{ name: string; value: string }> = [];
  let isSelfClosing = false;

  while (i < len) {
    // Skip whitespace and stray slashes between attributes (e.g., <img/onerror=...>)
    while (i < len && (isAsciiWhitespace(input[i]!) || input[i] === "/")) {
      if (input[i] === "/" && input[i + 1] === ">") {
        isSelfClosing = true;
      }
      i++;
    }
    if (i >= len) {
      return null; // Unterminated tag
    }
    if (input[i] === ">") {
      return { isClosing, isSelfClosing, name, attrs, nextIndex: i + 1 };
    }

    // Parse attribute name
    const attrStart = i;
    while (i < len && isAttrNameChar(input[i]!)) {
      i++;
    }
    if (i === attrStart) {
      // Unexpected character inside tag; skip forward to avoid infinite loop
      i++;
      continue;
    }
    const attrName = input.slice(attrStart, i).toLowerCase();

    while (i < len && isAsciiWhitespace(input[i]!)) {
      i++;
    }

    let attrVal = "";
    if (i < len && input[i] === "=") {
      i++;
      while (i < len && isAsciiWhitespace(input[i]!)) {
        i++;
      }
      if (i < len && (input[i] === '"' || input[i] === "'")) {
        const quote = input[i]!;
        i++;
        const valStart = i;
        while (i < len && input[i] !== quote) {
          i++;
        }
        if (i >= len) {
          return null; // Unterminated quoted attribute
        }
        attrVal = input.slice(valStart, i);
        i++; // Consume closing quote; immediately allow next attribute without requiring whitespace
      } else {
        const valStart = i;
        while (i < len && !isAsciiWhitespace(input[i]!) && input[i] !== ">") {
          i++;
        }
        attrVal = input.slice(valStart, i);
      }
    }

    if (!isClosing) {
      attrs.push({ name: attrName, value: attrVal });
    }
  }

  return null;
}

function serializeAllowedStartTag(tag: ParsedTag): string {
  const safeAttrs: string[] = [];
  const seen = new Set<string>();

  for (const attr of tag.attrs) {
    const attrName = attr.name;
    if (seen.has(attrName)) continue;

    if (attrName === "class") {
      seen.add(attrName);
      const decoded = decodeHtmlEntities(attr.value).trim();
      if (decoded) {
        safeAttrs.push(`class="${escapeAttr(decoded)}"`);
      }
    } else if (tag.name === "a" && attrName === "href") {
      seen.add(attrName);
      const safeHref = isSafeHrefUrl(attr.value);
      if (safeHref !== null) {
        safeAttrs.push(`href="${escapeAttr(safeHref)}"`);
      }
    } else if (tag.name === "a" && attrName === "rel") {
      seen.add(attrName);
      const decoded = decodeHtmlEntities(attr.value).trim();
      if (decoded) {
        safeAttrs.push(`rel="${escapeAttr(decoded)}"`);
      }
    } else if (tag.name === "a" && attrName === "target") {
      seen.add(attrName);
      const decoded = decodeHtmlEntities(attr.value).trim().toLowerCase();
      if (SAFE_TARGETS.has(decoded)) {
        safeAttrs.push(`target="${escapeAttr(decoded)}"`);
      }
    }
  }

  return safeAttrs.length > 0 ? `<${tag.name} ${safeAttrs.join(" ")}>` : `<${tag.name}>`;
}

export function sanitizeRemoteHtml(input: string | undefined | null): string {
  if (!input || typeof input !== "string") return "";

  const src = input.length > 65536 ? input.slice(0, 65536) : input;
  const len = src.length;
  const out: string[] = [];
  let suppressedStackTop: string | null = null;
  let i = 0;

  while (i < len) {
    const ltIdx = src.indexOf("<", i);
    if (ltIdx === -1) {
      if (!suppressedStackTop) {
        out.push(src.slice(i));
      }
      break;
    }

    if (ltIdx > i && !suppressedStackTop) {
      out.push(src.slice(i, ltIdx));
    }

    // HTML comment: <!-- ... -->
    if (src.startsWith("<!--", ltIdx)) {
      const endComment = src.indexOf("-->", ltIdx + 4);
      i = endComment === -1 ? len : endComment + 3;
      continue;
    }

    // DOCTYPE / declaration / processing instruction: <! ... > or <? ... >
    const nextChar = src[ltIdx + 1];
    if (nextChar === "!" || nextChar === "?") {
      const endDecl = src.indexOf(">", ltIdx + 2);
      i = endDecl === -1 ? len : endDecl + 1;
      continue;
    }

    const parsed = parseTagAt(src, ltIdx);
    if (!parsed) {
      if (!suppressedStackTop) {
        out.push("&lt;");
      }
      i = ltIdx + 1;
      continue;
    }

    i = parsed.nextIndex;

    if (suppressedStackTop) {
      if (parsed.isClosing && parsed.name === suppressedStackTop) {
        suppressedStackTop = null;
      }
      continue;
    }

    if (parsed.isClosing) {
      if (ALLOWED_TAGS.has(parsed.name) && !VOID_TAGS.has(parsed.name)) {
        out.push(`</${parsed.name}>`);
      }
      continue;
    }

    if (SUPPRESSED_BLOCK_TAGS.has(parsed.name)) {
      if (!parsed.isSelfClosing) {
        suppressedStackTop = parsed.name;
      }
      continue;
    }

    if (ALLOWED_TAGS.has(parsed.name)) {
      out.push(serializeAllowedStartTag(parsed));
    }
  }

  return out.join("").trim();
}
