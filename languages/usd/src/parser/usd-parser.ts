// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/usd — High-performance ASCII OpenUSD (.usda) Streaming Parser.
 */

import type { UsdPrim, UsdSpecifier, UsdStage, UsdStageMetadata, UsdValue, UsdVariantBranch } from "../types.js";
import { isCrateBuffer, isUsdzBuffer, parseUsdcCrate, parseUsdzBuffer } from "./usdz-crate.js";

const utf8Decoder = new TextDecoder("utf-8");

function normalizeStringList(val: UsdValue): string[] {
  const raw = Array.isArray(val) ? val : val !== null && val !== undefined ? [val] : [];
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item === "string" && item.trim()) {
      out.push(item.trim());
    }
  }
  return out;
}

export function parseUsd(input: string | Uint8Array): UsdStage {
  if (input instanceof Uint8Array) {
    if (isUsdzBuffer(input)) {
      return parseUsdzBuffer(input);
    }
    if (isCrateBuffer(input)) {
      return parseUsdcCrate(input);
    }
    return parseUsd(utf8Decoder.decode(input));
  }

  const content = input;
  const stageMetadata: UsdStageMetadata = {};
  const prims = new Map<string, UsdPrim>();
  const rootPrims: UsdPrim[] = [];
  const overrides: UsdPrim[] = [];

  let idx = 0;
  const len = content.length;
  let line = 1;
  let col = 1;

  function advance(n = 1): void {
    for (let k = 0; k < n; k++) {
      if (idx < len) {
        if (content[idx] === "\n") {
          line++;
          col = 1;
        } else {
          col++;
        }
        idx++;
      }
    }
  }

  function skipWhitespaceAndComments(): void {
    while (idx < len) {
      const ch = content[idx]!;
      if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
        advance();
      } else if (ch === "#") {
        // Comment, except #usda header on line 1
        if (idx === 0 && content.startsWith("#usda", idx)) {
          // skip header line
          while (idx < len && content[idx] !== "\n") advance();
        } else {
          while (idx < len && content[idx] !== "\n") advance();
        }
      } else {
        break;
      }
    }
  }

  function peek(): string {
    skipWhitespaceAndComments();
    return idx < len ? content[idx]! : "";
  }

  function consume(char: string): boolean {
    skipWhitespaceAndComments();
    if (idx < len && content[idx] === char) {
      advance();
      return true;
    }
    return false;
  }

  function matchKeyword(kw: string): boolean {
    skipWhitespaceAndComments();
    if (!content.startsWith(kw, idx)) return false;
    const after = idx + kw.length;
    if (after >= len) return true;
    const nextCh = content[after]!;
    return !/[a-zA-Z0-9_:-]/.test(nextCh);
  }

  function matchPrefixedRel(): boolean {
    skipWhitespaceAndComments();
    const slice = content.slice(idx, Math.min(len, idx + 48));
    return /^(?:(?:prepend|append|add|delete|custom|uniform)\s+)*rel(?:\s|$)/.test(slice);
  }

  function readIdentifier(): string {
    skipWhitespaceAndComments();
    let id = "";
    while (idx < len) {
      const ch = content[idx]!;
      if (
        /[a-zA-Z0-9_.-]/.test(ch) ||
        (ch === "+" && (id.length === 0 || /[eE]$/.test(id))) ||
        (ch === ":" && idx + 1 < len && /[a-zA-Z0-9_]/.test(content[idx + 1]!))
      ) {
        id += ch;
        advance();
      } else if (ch === "[" && idx + 1 < len && content[idx + 1] === "]") {
        id += "[]";
        advance(2);
      } else {
        break;
      }
    }
    return id;
  }

  function readString(): string {
    skipWhitespaceAndComments();
    const quote = content[idx]!;
    if (quote !== '"' && quote !== "'") return "";
    advance();
    let str = "";
    while (idx < len && content[idx] !== quote) {
      if (content[idx] === "\\" && idx + 1 < len) {
        advance();
        str += content[idx]!;
        advance();
      } else {
        str += content[idx]!;
        advance();
      }
    }
    if (idx < len && content[idx] === quote) advance();
    return str;
  }

  function readPathRef(): string {
    skipWhitespaceAndComments();
    if (content[idx] !== "<") return "";
    advance();
    let p = "";
    while (idx < len && content[idx] !== ">") {
      p += content[idx]!;
      advance();
    }
    if (idx < len && content[idx] === ">") advance();
    return p;
  }

  function readValue(): UsdValue {
    skipWhitespaceAndComments();
    if (idx >= len) return null;

    const ch = content[idx]!;
    if (ch === '"' || ch === "'") {
      return readString();
    }
    if (ch === "@") {
      advance();
      let assetPath = "";
      while (idx < len && content[idx] !== "@") {
        assetPath += content[idx]!;
        advance();
      }
      if (idx < len && content[idx] === "@") advance();
      if (idx < len && content[idx] === "<") {
        const target = readPathRef();
        return `@${assetPath}@<${target}>`;
      }
      return `@${assetPath}@`;
    }
    if (ch === "<") {
      return `<${readPathRef()}>`;
    }
    if (ch === "(") {
      // Tuple / vector / matrix
      advance();
      const items: UsdValue[] = [];
      while (idx < len) {
        skipWhitespaceAndComments();
        if (consume(")")) break;
        const prevIdx = idx;
        items.push(readValue());
        consume(",");
        if (idx === prevIdx) advance();
      }
      return items;
    }
    if (ch === "[") {
      // Array
      advance();
      const items: UsdValue[] = [];
      while (idx < len) {
        skipWhitespaceAndComments();
        if (consume("]")) break;
        const prevIdx = idx;
        items.push(readValue());
        consume(",");
        if (idx === prevIdx) advance();
      }
      return items;
    }

    if (ch === "{") {
      // Dictionary / block literal (e.g. customLayerData = { ... })
      advance();
      const dict: Record<string, UsdValue> = {};
      while (idx < len) {
        skipWhitespaceAndComments();
        if (consume("}")) break;
        let k1 = readIdentifier();
        if (!k1) {
          advance();
          continue;
        }
        skipWhitespaceAndComments();
        if (idx < len && content[idx] !== "=" && content[idx] !== "}") {
          const k2 = readIdentifier();
          if (k2) k1 = k2;
        }
        consume("=");
        dict[k1] = readValue();
        consume(",");
        consume(";");
      }
      return dict;
    }

    // Number, Boolean, or token
    const token = readIdentifier();
    if (token === "true") return true;
    if (token === "false") return false;
    const num = Number(token);
    if (!Number.isNaN(num) && token !== "") return num;
    if (token === "") {
      if (idx < len) advance();
      return null;
    }
    return token;
  }

  // 1. Stage metadata block before any prims
  skipWhitespaceAndComments();
  if (peek() === "(") {
    consume("(");
    while (idx < len) {
      skipWhitespaceAndComments();
      if (consume(")")) break;
      let key = readIdentifier();
      if (key === "prepend" || key === "append" || key === "add" || key === "delete") {
        key = readIdentifier();
      }
      if (!key) {
        advance();
        continue;
      }
      consume("=");
      const val = readValue();
      if (key === "defaultPrim") stageMetadata.defaultPrim = String(val);
      else if (key === "metersPerUnit") stageMetadata.metersPerUnit = Number(val);
      else if (key === "upAxis") stageMetadata.upAxis = String(val) as "Y" | "Z";
      else if (key === "timeCodesPerSecond") stageMetadata.timeCodesPerSecond = Number(val);
      else if (key === "startTimeCode") stageMetadata.startTimeCode = Number(val);
      else if (key === "endTimeCode") stageMetadata.endTimeCode = Number(val);
      else if (key === "subLayers") {
        const list = normalizeStringList(val);
        if (list.length > 0) stageMetadata.subLayers = list;
      } else if (key === "customLayerData" && val && typeof val === "object" && !Array.isArray(val)) {
        stageMetadata.customLayerData = val as Record<string, UsdValue>;
      }
      consume(",");
      consume(";");
    }
  }

  function readParenMetadata(): Record<string, UsdValue> | undefined {
    skipWhitespaceAndComments();
    if (peek() !== "(") return undefined;
    consume("(");
    const meta: Record<string, UsdValue> = {};
    while (idx < len) {
      skipWhitespaceAndComments();
      if (consume(")")) break;
      const metaKey = readIdentifier();
      if (!metaKey) {
        advance();
        continue;
      }
      if (consume("=")) {
        meta[metaKey] = readValue();
      } else {
        meta[metaKey] = true;
      }
      consume(",");
      consume(";");
    }
    return Object.keys(meta).length > 0 ? meta : undefined;
  }

  function parseBodyStatements(
    ownerPath: string,
    target: {
      attributes: UsdPrim["attributes"];
      relationships: UsdPrim["relationships"];
      children: UsdPrim["children"];
      variantSets?: string[] | undefined;
      variantBlocks?: Map<string, Map<string, UsdVariantBranch>> | undefined;
    },
    registerInStage: boolean,
  ): void {
    while (idx < len) {
      skipWhitespaceAndComments();
      if (consume("}")) break;

      if (matchKeyword("def") || matchKeyword("over") || matchKeyword("class")) {
        const child = parsePrim(ownerPath, registerInStage);
        if (child) {
          if (registerInStage) {
            const existingChild = target.children.get(child.name);
            if (child.specifier === "over") {
              overrides.push(child);
              if (!existingChild) {
                target.children.set(child.name, child);
              }
              if (!prims.has(child.path)) {
                prims.set(child.path, child);
              }
            } else {
              target.children.set(child.name, child);
              prims.set(child.path, child);
            }
          } else {
            target.children.set(child.name, child);
          }
        }
        continue;
      }

      // Variant set block: variantSet "setName" = { "branchA" { ... } "branchB" { ... } }
      if (matchKeyword("variantSet")) {
        readIdentifier(); // "variantSet"
        const setName = readString() || readIdentifier();
        consume("=");
        if (consume("{")) {
          if (!target.variantBlocks) target.variantBlocks = new Map();
          let branches = target.variantBlocks.get(setName);
          if (!branches) {
            branches = new Map();
            target.variantBlocks.set(setName, branches);
          }
          if (target.variantSets && setName && !target.variantSets.includes(setName)) {
            target.variantSets.push(setName);
          }
          while (idx < len) {
            skipWhitespaceAndComments();
            if (consume("}")) break;
            const branchName = peek() === '"' || peek() === "'" ? readString() : readIdentifier();
            if (!branchName) {
              advance();
              continue;
            }
            const branchApiSchemas: string[] = [];
            skipWhitespaceAndComments();
            if (peek() === "(") {
              consume("(");
              while (idx < len) {
                skipWhitespaceAndComments();
                if (consume(")")) break;
                let opOrKey = readIdentifier();
                let key = opOrKey;
                if (opOrKey === "prepend" || opOrKey === "append" || opOrKey === "add" || opOrKey === "delete") {
                  key = readIdentifier();
                }
                if (!key) {
                  advance();
                  continue;
                }
                if (consume("=")) {
                  const mv = readValue();
                  if (key === "apiSchemas") {
                    for (const s of normalizeStringList(mv)) branchApiSchemas.push(s);
                  }
                }
                consume(",");
                consume(";");
              }
            }
            const branch: UsdVariantBranch = {
              name: branchName,
              attributes: new Map(),
              relationships: new Map(),
              children: new Map(),
              ...(branchApiSchemas.length > 0 ? { apiSchemas: branchApiSchemas } : {}),
            };
            if (consume("{")) {
              parseBodyStatements(ownerPath, branch, false);
            }
            branches.set(branchName, branch);
          }
        }
        continue;
      }

      // Relationship: [prepend|append|add|delete|custom|uniform] rel <name> [= <path> | [<path>, ...]]
      if (matchPrefixedRel()) {
        const relLine = line;
        const relCol = col;
        let tok = readIdentifier();
        while (
          tok === "prepend" ||
          tok === "append" ||
          tok === "add" ||
          tok === "delete" ||
          tok === "custom" ||
          tok === "uniform"
        ) {
          tok = readIdentifier();
        }
        // tok is "rel"
        const relName = readIdentifier();
        let targets: string[] = [];
        if (consume("=")) {
          const val = readValue();
          if (val !== null && val !== undefined) {
            targets = Array.isArray(val)
              ? val.map((v) => String(v).replace(/[<>]/g, "")).filter(Boolean)
              : [String(val).replace(/[<>]/g, "")].filter(Boolean);
          }
        }
        readParenMetadata();
        if (relName) {
          target.relationships.set(relName, {
            name: relName,
            targets,
            range: { startLine: relLine, startColumn: relCol, endLine: line, endColumn: col },
          });
        }
        continue;
      }

      // Attribute: [uniform|custom|prepend|append|add|delete] <type> <name> = <val>  or  <name>.timeSamples = { ... }
      const attrLine = line;
      const attrCol = col;
      let id1 = readIdentifier();
      while (
        id1 === "uniform" ||
        id1 === "custom" ||
        id1 === "prepend" ||
        id1 === "append" ||
        id1 === "add" ||
        id1 === "delete"
      ) {
        id1 = readIdentifier();
      }

      if (!id1) {
        advance();
        continue;
      }

      let attrType = id1;
      let attrName = readIdentifier();

      // Check for timeSamples: name.timeSamples = { ... }
      if (attrName.includes(".timeSamples") || content.startsWith(".timeSamples", idx)) {
        if (content.startsWith(".timeSamples", idx)) {
          readIdentifier(); // consume .timeSamples
        }
        consume("=");
        const timeSamples = new Map<number, UsdValue>();
        if (consume("{")) {
          while (idx < len) {
            skipWhitespaceAndComments();
            if (consume("}")) break;
            const tStr = readIdentifier();
            if (!tStr) {
              advance();
              continue;
            }
            consume(":");
            const tVal = readValue();
            timeSamples.set(Number(tStr), tVal);
            consume(",");
          }
        }
        const cleanName = attrName.replace(".timeSamples", "");
        target.attributes.set(cleanName, {
          name: cleanName,
          type: attrType,
          value: null,
          timeSamples,
          range: { startLine: attrLine, startColumn: attrCol, endLine: line, endColumn: col },
        });
        continue;
      }

      if (!attrName) {
        // Attribute without explicit type
        attrName = attrType;
        attrType = "auto";
      }

      let attrVal: UsdValue = null;
      if (consume("=")) {
        attrVal = readValue();
      }

      const attrMetadata = readParenMetadata();

      target.attributes.set(attrName, {
        name: attrName,
        type: attrType,
        value: attrVal,
        ...(attrMetadata ? { metadata: attrMetadata } : {}),
        range: { startLine: attrLine, startColumn: attrCol, endLine: line, endColumn: col },
      });
    }
  }

  // 2. Prim parser
  function parsePrim(parentPath: string | null, registerInStage = true): UsdPrim | null {
    skipWhitespaceAndComments();
    if (idx >= len) return null;

    const startLine = line;
    const startCol = col;
    const startOffset = idx;

    const specifierToken = readIdentifier();
    if (specifierToken !== "def" && specifierToken !== "over" && specifierToken !== "class") {
      return null;
    }

    const specifier = specifierToken as UsdSpecifier;
    let typeName = "";
    let primName = "";

    skipWhitespaceAndComments();
    if (peek() === '"' || peek() === "'") {
      // Typeless def "Name" defaults to Xform; typeless over/class keeps empty typeName so overrides don't clobber types
      typeName = specifier === "def" ? "Xform" : "";
      primName = readString();
    } else {
      typeName = readIdentifier();
      primName = readString();
    }

    if (!primName) primName = "unnamed";
    const currentPath = parentPath ? `${parentPath}/${primName}` : `/${primName}`;

    const apiSchemas: string[] = [];
    const references: string[] = [];
    const payload: string[] = [];
    const inherits: string[] = [];
    const specializes: string[] = [];
    const variantSets: string[] = [];
    let variantSelections: Record<string, string> | undefined = undefined;
    let kind: string | undefined = undefined;

    // Optional metadata block: ( kind = "component" prepend apiSchemas = ["..."] references = @...@ )
    skipWhitespaceAndComments();
    if (peek() === "(") {
      consume("(");
      while (idx < len) {
        skipWhitespaceAndComments();
        if (consume(")")) break;
        const opOrKey = readIdentifier();
        let key = opOrKey;
        if (
          opOrKey === "prepend" ||
          opOrKey === "append" ||
          opOrKey === "add" ||
          opOrKey === "delete" ||
          opOrKey === "reorder" ||
          opOrKey === "explicit"
        ) {
          key = readIdentifier();
        }
        if (!key) {
          advance();
          continue;
        }
        let metaVal: UsdValue = null;
        if (consume("=")) {
          metaVal = readValue();
        }
        if (key === "apiSchemas") {
          for (const s of normalizeStringList(metaVal)) apiSchemas.push(s);
        } else if (key === "kind" && metaVal !== null && metaVal !== undefined) {
          kind = String(metaVal);
        } else if (key === "references") {
          for (const s of normalizeStringList(metaVal)) references.push(s);
        } else if (key === "payload") {
          for (const s of normalizeStringList(metaVal)) payload.push(s);
        } else if (key === "inherits") {
          for (const s of normalizeStringList(metaVal)) inherits.push(s.replace(/[<>]/g, ""));
        } else if (key === "specializes") {
          for (const s of normalizeStringList(metaVal)) specializes.push(s.replace(/[<>]/g, ""));
        } else if (key === "variantSets") {
          for (const s of normalizeStringList(metaVal)) variantSets.push(s);
        } else if (key === "variants" && metaVal && typeof metaVal === "object" && !Array.isArray(metaVal)) {
          variantSelections = variantSelections ?? {};
          for (const [k, v] of Object.entries(metaVal as Record<string, UsdValue>)) {
            if (typeof v === "string") variantSelections[k] = v;
          }
        }
        consume(",");
        consume(";");
      }
    }

    const prim: UsdPrim = {
      specifier,
      typeName,
      name: primName,
      path: currentPath,
      apiSchemas,
      kind,
      ...(references.length > 0 ? { references } : {}),
      ...(payload.length > 0 ? { payload } : {}),
      ...(inherits.length > 0 ? { inherits } : {}),
      ...(specializes.length > 0 ? { specializes } : {}),
      ...(variantSets.length > 0 ? { variantSets } : {}),
      ...(variantSelections ? { variantSelections } : {}),
      attributes: new Map(),
      relationships: new Map(),
      children: new Map(),
      parentPath,
      range: {
        startLine,
        startColumn: startCol,
        endLine: line,
        endColumn: col,
        startOffset,
      },
    };

    if (consume("{")) {
      parseBodyStatements(currentPath, prim, registerInStage);
      if (prim.variantBlocks && prim.variantBlocks.size > 0 && !prim.variantSets) {
        prim.variantSets = Array.from(prim.variantBlocks.keys());
      }
    }

    if (prim.range) {
      prim.range.endLine = line;
      prim.range.endColumn = col;
      prim.range.endOffset = idx;
    }

    return prim;
  }

  // 3. Top-level stage prims
  while (idx < len) {
    skipWhitespaceAndComments();
    if (idx >= len) break;
    const rootPrim = parsePrim(null, true);
    if (rootPrim) {
      if (rootPrim.specifier === "over") {
        overrides.push(rootPrim);
        if (!prims.has(rootPrim.path)) {
          rootPrims.push(rootPrim);
          prims.set(rootPrim.path, rootPrim);
        }
      } else {
        const existingIdx = rootPrims.findIndex((p) => p.path === rootPrim.path && p.specifier === "over");
        if (existingIdx >= 0) {
          rootPrims[existingIdx] = rootPrim;
        } else {
          rootPrims.push(rootPrim);
        }
        prims.set(rootPrim.path, rootPrim);
      }
    } else {
      advance();
    }
  }

  return {
    metadata: stageMetadata,
    prims,
    rootPrims,
    ...(overrides.length > 0 ? { overrides } : {}),
  };
}
