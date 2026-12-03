// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  createLinearCstView,
  getLinearCharSpan,
  getLinearNodeText,
  rawOffsetToRow,
  rawToCharOffset,
  visitVisibleChildren,
  type LinearCstView,
} from "@modelscript/dsl";
import {
  getOrLoadLanguageWasmParser,
  registerPreloadedWasmParser,
  resolveLanguageWasmPath,
} from "@modelscript/dsl/bindings";
import { createWasmParser, createWasmParserSync } from "../../src-gen/bindings.js";
import type {
  GlmClassDef,
  GlmClassField,
  GlmClock,
  GlmDirective,
  GlmModule,
  GlmObject,
  GlmSchedule,
  GlmSourceSpan,
} from "../types.js";

type GridlabdWasmParser = ReturnType<typeof createWasmParserSync>["parser"];

/** Resolves the filesystem path or URL to `@modelscript/gridlabd/parser.wasm`. */
export function getGridlabdWasmPath(): string {
  return resolveLanguageWasmPath(import.meta.url, "gridlabd");
}

/** Instantiates the native `gridlabd` WebAssembly GLR parser asynchronously. */
export async function createGridlabdWasmParser(wasmUrlOrBytes?: string | Uint8Array | ArrayBuffer) {
  const target = wasmUrlOrBytes ?? getGridlabdWasmPath();
  const res = await createWasmParser(target as Parameters<typeof createWasmParser>[0]);
  registerPreloadedWasmParser("gridlabd", res.parser as never, res.facade as never);
  return res;
}

/** Registers a pre-instantiated GridLAB-D WebAssembly GLR parser. */
export function setGridlabdWasmParser(parser: GridlabdWasmParser | null | undefined): void {
  registerPreloadedWasmParser("gridlabd", parser as never);
}

/** Returns the cached or pre-loaded GridLAB-D WebAssembly GLR parser. */
export function getGridlabdWasmParser(): GridlabdWasmParser {
  return getOrLoadLanguageWasmParser("gridlabd", import.meta.url, createWasmParserSync);
}

function unquote(val: string): string {
  const trimmed = val.trim();
  if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'"))) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function spanForNode(view: LinearCstView, ptr: number, rawOffset: number): GlmSourceSpan {
  const [startOffset, endOffset] = getLinearCharSpan(view, ptr, rawOffset);
  const startRow = rawOffsetToRow(view, rawOffset);
  const endRow = rawOffsetToRow(view, rawOffset + (endOffset - startOffset) * view.encMult);
  const startLineChar = rawToCharOffset(view, view.lineStarts[startRow] ?? 0);
  const endLineChar = rawToCharOffset(view, view.lineStarts[endRow] ?? 0);
  return {
    line: startRow + 1,
    column: Math.max(1, startOffset - startLineChar + 1),
    endLine: endRow + 1,
    endColumn: Math.max(1, endOffset - endLineChar + 1),
    startOffset,
    endOffset,
  };
}

function parsePropAssignment(
  view: LinearCstView,
  ptr: number,
  rawOffset: number,
): { key: string; value: string } | null {
  let key = "";
  let value = "";
  visitVisibleChildren(view, ptr, rawOffset, (cp, coff, ct) => {
    if (ct === "Identifier" && !key) {
      key = getLinearNodeText(view, cp, coff).trim();
    } else if (ct === "PropertyValue") {
      value = unquote(getLinearNodeText(view, cp, coff));
    }
  });
  return key ? { key, value } : null;
}

function parseObjectNode(view: LinearCstView, ptr: number, rawOffset: number, parentName?: string): GlmObject {
  let className = "";
  let id: string | undefined;
  let sawColon = false;
  const properties: Record<string, string> = {};
  const children: GlmObject[] = [];

  visitVisibleChildren(view, ptr, rawOffset, (cp, coff, ct) => {
    const txt = getLinearNodeText(view, cp, coff).trim();
    if (txt === ":") {
      sawColon = true;
    } else if ((ct === "Identifier" || ct === "NumberLiteral") && !className) {
      className = txt;
    } else if ((ct === "Identifier" || ct === "NumberLiteral") && sawColon && id === undefined) {
      id = txt;
    } else if (ct === "PropertyAssignment") {
      const prop = parsePropAssignment(view, cp, coff);
      if (prop) properties[prop.key] = prop.value;
    } else if (ct === "ObjectBlock") {
      const child = parseObjectNode(view, cp, coff, properties["name"] ?? (id ? `${className}:${id}` : undefined));
      children.push(child);
    }
  });

  const name = properties["name"];
  const parent = properties["parent"] ?? parentName;
  if (parent && !properties["parent"]) {
    properties["parent"] = parent;
  }

  return {
    className,
    name,
    id,
    parent,
    properties,
    children,
    span: spanForNode(view, ptr, rawOffset),
  };
}

/**
 * Parses a GridLAB-D (.glm) source string strictly via `parser.wasm` and zero-allocation linear CST.
 */
export function parseGridlabdViaWasm(source: string): {
  directives: GlmDirective[];
  clock: GlmClock | undefined;
  modules: GlmModule[];
  classes: GlmClassDef[];
  schedules: GlmSchedule[];
  objects: GlmObject[];
} {
  const directives: GlmDirective[] = [];
  let clock: GlmClock | undefined;
  const modules: GlmModule[] = [];
  const classes: GlmClassDef[] = [];
  const schedules: GlmSchedule[] = [];
  const objects: GlmObject[] = [];

  const tree = getGridlabdWasmParser().parse(source);
  const view = createLinearCstView(tree);
  if (!view) {
    return { directives, clock, modules, classes, schedules, objects };
  }

  const visitTop = (ptr: number, rawOffset: number, typeName: string): void => {
    switch (typeName) {
      case "PreprocessorDirective": {
        let kind: "set" | "define" | "include" = "set";
        let name = "";
        let value = "";
        visitVisibleChildren(view, ptr, rawOffset, (cp, coff, ct) => {
          const text = getLinearNodeText(view, cp, coff).trim();
          if (text === "#set") kind = "set";
          else if (text === "#define") kind = "define";
          else if (text === "#include") {
            kind = "include";
            name = "include";
          } else if (ct === "DirectiveValue") {
            value = unquote(text);
          } else if (ct === "Identifier" && !name) {
            name = text;
          } else if ((ct === "StringLiteral" || ct === "Identifier") && kind === "include") {
            value = unquote(text);
          }
        });
        directives.push({ kind, name, value, span: spanForNode(view, ptr, rawOffset) });
        break;
      }
      case "GlobalDirective": {
        let name = "";
        let value = "";
        visitVisibleChildren(view, ptr, rawOffset, (cp, coff, ct) => {
          if (ct === "Identifier" && !name) name = getLinearNodeText(view, cp, coff).trim();
          else if (ct === "DirectiveValue") value = unquote(getLinearNodeText(view, cp, coff));
        });
        directives.push({ kind: "global", name, value, span: spanForNode(view, ptr, rawOffset) });
        break;
      }
      case "ClockBlock": {
        const properties: Record<string, string> = {};
        visitVisibleChildren(view, ptr, rawOffset, (cp, coff, ct) => {
          if (ct === "PropertyAssignment") {
            const prop = parsePropAssignment(view, cp, coff);
            if (prop) properties[prop.key] = prop.value;
          }
        });
        clock = {
          timezone: properties["timezone"],
          starttime: properties["starttime"],
          stoptime: properties["stoptime"],
          timestamp: properties["timestamp"],
          properties,
          span: spanForNode(view, ptr, rawOffset),
        };
        break;
      }
      case "ModuleBlock": {
        let modName = "";
        const properties: Record<string, string> = {};
        visitVisibleChildren(view, ptr, rawOffset, (cp, coff, ct) => {
          if (ct === "Identifier" && !modName) {
            modName = getLinearNodeText(view, cp, coff).trim();
          } else if (ct === "PropertyAssignment") {
            const prop = parsePropAssignment(view, cp, coff);
            if (prop) properties[prop.key] = prop.value;
          }
        });
        modules.push({ name: modName, properties, span: spanForNode(view, ptr, rawOffset) });
        break;
      }
      case "ClassBlock": {
        let className = "";
        const fields: GlmClassField[] = [];
        visitVisibleChildren(view, ptr, rawOffset, (cp, coff, ct) => {
          if (ct === "Identifier" && !className) {
            className = getLinearNodeText(view, cp, coff).trim();
          } else if (ct === "ClassFieldDecl") {
            const idents: string[] = [];
            visitVisibleChildren(view, cp, coff, (fp, foff, ft) => {
              if (ft === "Identifier") idents.push(getLinearNodeText(view, fp, foff).trim());
            });
            if (idents.length >= 2) {
              fields.push({ type: idents[0]!, name: idents[1]!, unit: idents[2] });
            }
          }
        });
        classes.push({ name: className, fields, span: spanForNode(view, ptr, rawOffset) });
        break;
      }
      case "ScheduleBlock": {
        let schedName = "";
        const entries: string[] = [];
        visitVisibleChildren(view, ptr, rawOffset, (cp, coff, ct) => {
          if (ct === "Identifier" && !schedName) {
            schedName = getLinearNodeText(view, cp, coff).trim();
          } else if (ct === "ScheduleEntry") {
            entries.push(getLinearNodeText(view, cp, coff).trim());
          }
        });
        schedules.push({
          name: schedName,
          body: entries.join("\n"),
          span: spanForNode(view, ptr, rawOffset),
        });
        break;
      }
      case "ObjectBlock": {
        objects.push(parseObjectNode(view, ptr, rawOffset));
        break;
      }
      default: {
        visitVisibleChildren(view, ptr, rawOffset, (cp, coff, ct) => {
          visitTop(cp, coff, ct);
        });
        break;
      }
    }
  };

  visitVisibleChildren(view, view.rootPtr, 0, (cp, coff, ct) => {
    visitTop(cp, coff, ct);
  });

  return { directives, clock, modules, classes, schedules, objects };
}
