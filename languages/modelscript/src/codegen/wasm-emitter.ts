// SPDX-License-Identifier: AGPL-3.0-or-later

import wabt from "wabt";
import type { ModuleGraph } from "../module-graph.js";
import {
  getTypeSizeAndAlign,
  isFloatLiteral,
  ModelScriptQueryEngine,
  parseTypeName,
  unwrapNode,
  type ModelScriptCstNode,
  type ModelScriptType,
  type StructFieldLayout,
  type StructLayout,
} from "../queries.js";

/**
 * Parses a decimal, hex (`0x`), binary (`0b`), or octal (`0o`) integer literal into a `bigint`.
 */
function parseIntLiteral(text: string): bigint {
  const trimmed = text.trim();
  try {
    return BigInt(trimmed);
  } catch {
    return BigInt(Math.trunc(Number(trimmed) || 0));
  }
}

/**
 * Maps a ModelScript source type annotation to its underlying WebAssembly value type (`i32`, `i64`, `f32`, `f64`, or `void`).
 */
export function toWasmType(typeStr?: string): string {
  if (!typeStr) return "i32";
  const trimmed = typeStr.trim();
  switch (trimmed) {
    case "i8":
    case "u8":
    case "i16":
    case "u16":
    case "i32":
    case "u32":
    case "bool":
    case "usize":
    case "isize":
      return "i32";
    case "i64":
    case "u64":
      return "i64";
    case "f32":
      return "f32";
    case "f64":
      return "f64";
    case "void":
      return "void";
    default:
      return "i32"; // Pointers to structs/arrays/strings are i32 in WASM32
  }
}

/**
 * Converts a semantic `ModelScriptType` into its corresponding WASM register type.
 */
function modelScriptTypeToWasm(type: ModelScriptType): string {
  switch (type.kind) {
    case "f64":
      return "f64";
    case "f32":
      return "f32";
    case "i64":
    case "u64":
      return "i64";
    case "void":
      return "void";
    default:
      return "i32";
  }
}

/**
 * Returns the WASM load instruction for a given `ModelScriptType`.
 */
function loadInstrForType(type: ModelScriptType): string {
  switch (type.kind) {
    case "i8":
      return "i32.load8_s";
    case "u8":
    case "bool":
      return "i32.load8_u";
    case "i16":
      return "i32.load16_s";
    case "u16":
      return "i32.load16_u";
    case "i64":
    case "u64":
      return "i64.load";
    case "f32":
      return "f32.load";
    case "f64":
      return "f64.load";
    default:
      return "i32.load";
  }
}

/**
 * Returns the WASM store instruction for a given `ModelScriptType`.
 */
function storeInstrForType(type: ModelScriptType): string {
  switch (type.kind) {
    case "i8":
    case "u8":
    case "bool":
      return "i32.store8";
    case "i16":
    case "u16":
      return "i32.store16";
    case "i64":
    case "u64":
      return "i64.store";
    case "f32":
      return "f32.store";
    case "f64":
      return "f64.store";
    default:
      return "i32.store";
  }
}

/**
 * Emits masking/sign-extension instructions when narrowing to sub-32-bit integer or bool types.
 */
function narrowInstructionsForType(type: ModelScriptType): string[] {
  switch (type.kind) {
    case "i8":
      return ["i32.const 24", "i32.shl", "i32.const 24", "i32.shr_s"];
    case "u8":
      return ["i32.const 255", "i32.and"];
    case "i16":
      return ["i32.const 16", "i32.shl", "i32.const 16", "i32.shr_s"];
    case "u16":
      return ["i32.const 65535", "i32.and"];
    case "bool":
      return ["i32.const 0", "i32.ne"];
    default:
      return [];
  }
}

export interface HostImportSpec {
  module: string;
  externalName: string;
  wasmName: string;
  params: string[];
  returnType: string;
}

export interface ModuleGlobalSpec {
  name: string;
  wasmName: string;
  wasmType: string;
  semanticType: ModelScriptType;
  isConst: boolean;
  isExported: boolean;
  initExprWat: string;
}

/**
 * WebAssembly code generator for ModelScript that lowers linear CST nodes into
 * WebAssembly Text Format (WAT) and binary `.wasm` modules via `wabt`.
 */
export class WasmEmitter {
  private locals = new Map<string, string>(); // name -> wasmType
  private localTypes = new Map<string, ModelScriptType>(); // name -> semantic type
  private structLayouts = new Map<string, StructLayout>();
  private fnReturnTypes = new Map<string, string>();
  private fnParamTypes = new Map<string, string[]>();
  private moduleGlobals = new Map<string, ModuleGlobalSpec>();
  private hostImports = new Map<string, HostImportSpec>(); // key: `${module}:${externalName}` -> spec
  private stringPool = new Map<string, { offset: number; byteLength: number; watData: string }>();
  private nextDataOffset = 64;
  private queries = new ModelScriptQueryEngine();
  private loopCounter = 0;
  private switchCounter = 0;
  private switchIdMap = new WeakMap<ModelScriptCstNode, number>();
  private controlStack: Array<{ breakLabel: string; continueLabel?: string }> = [];
  private currentFnReturnType = "i32";
  private flworIdMap = new WeakMap<ModelScriptCstNode, number>();
  private flworCounter = 0;
  // Multi-module symbol resolution hooks (empty in single-file mode)
  private activePrefix = "";
  private activeFnRenameMap = new Map<string, string>();
  private activeGlobalRenameMap = new Map<string, string>();
  private activeStructRenameMap = new Map<string, string>();

  private getSwitchId(node: ModelScriptCstNode): number {
    let id = this.switchIdMap.get(node);
    if (id === undefined) {
      id = ++this.switchCounter;
      this.switchIdMap.set(node, id);
    }
    return id;
  }

  private resolveFnWasmName(name: string): string {
    return this.activeFnRenameMap.get(name) ?? `${this.activePrefix}${name}`;
  }

  private resolveGlobalSpec(name: string): ModuleGlobalSpec | undefined {
    const mapped = this.activeGlobalRenameMap.get(name) ?? `${this.activePrefix}${name}`;
    return this.moduleGlobals.get(mapped) ?? this.moduleGlobals.get(name);
  }

  private resolveStructLayoutByName(name: string): StructLayout | undefined {
    const mapped = this.activeStructRenameMap.get(name);
    if (mapped && this.structLayouts.has(mapped)) return this.structLayouts.get(mapped);
    if (this.activePrefix && this.structLayouts.has(`${this.activePrefix}${name}`)) {
      return this.structLayouts.get(`${this.activePrefix}${name}`);
    }
    return this.structLayouts.get(name);
  }

  private registerMathImport(fnName: string, paramCount: number): string {
    const key = `Math:${fnName}`;
    let spec = this.hostImports.get(key);
    if (!spec) {
      spec = {
        module: "Math",
        externalName: fnName,
        wasmName: `__math_${fnName}`,
        params: Array.from({ length: paramCount }, () => "f64"),
        returnType: "f64",
      };
      this.hostImports.set(key, spec);
    }
    return spec.wasmName;
  }

  private tryEvalConstantInit(
    rawValNode: ModelScriptCstNode | null | undefined,
    targetWasmType: string,
  ): string | null {
    if (!rawValNode) {
      return `${targetWasmType}.const 0`;
    }
    const valNode = unwrapNode(rawValNode);
    if (!valNode) return `${targetWasmType}.const 0`;

    if (valNode.type === "NUMBER") {
      const text = valNode.text || "0";
      if (targetWasmType === "f64" || targetWasmType === "f32") {
        const val = isFloatLiteral(text) ? text : String(Number(parseIntLiteral(text)));
        return `${targetWasmType}.const ${val}`;
      }
      if (targetWasmType === "i64") {
        const val = isFloatLiteral(text) ? BigInt(Math.trunc(Number(text))) : BigInt.asIntN(64, parseIntLiteral(text));
        return `i64.const ${val}`;
      }
      const val = isFloatLiteral(text) ? BigInt(Math.trunc(Number(text))) : BigInt.asIntN(32, parseIntLiteral(text));
      return `i32.const ${val}`;
    }
    if (valNode.type === "BOOLEAN") {
      return `i32.const ${valNode.text === "true" ? 1 : 0}`;
    }
    if (valNode.type === "UnaryExpression") {
      const op = valNode.childForFieldName?.("operator")?.text;
      const operand = unwrapNode(valNode.childForFieldName?.("operand"));
      if ((op === "-" || op === "+") && operand?.type === "NUMBER") {
        const text = operand.text || "0";
        const sign = op === "-" ? -1 : 1;
        if (targetWasmType === "f64" || targetWasmType === "f32") {
          const num = (isFloatLiteral(text) ? Number(text) : Number(parseIntLiteral(text))) * sign;
          return `${targetWasmType}.const ${num}`;
        }
        if (targetWasmType === "i64") {
          const raw = isFloatLiteral(text) ? BigInt(Math.trunc(Number(text))) : parseIntLiteral(text);
          return `i64.const ${BigInt.asIntN(64, op === "-" ? -raw : raw)}`;
        }
        const raw = isFloatLiteral(text) ? BigInt(Math.trunc(Number(text))) : parseIntLiteral(text);
        return `i32.const ${BigInt.asIntN(32, op === "-" ? -raw : raw)}`;
      }
    }
    if (valNode.type === "AsExpression") {
      return this.tryEvalConstantInit(valNode.childForFieldName?.("expression"), targetWasmType);
    }
    if (valNode.type === "PostfixExpression") {
      const obj = unwrapNode(valNode.childForFieldName?.("object"))?.text;
      const prop = valNode.childForFieldName?.("property")?.text;
      if (obj === "Math" && prop === "PI") {
        return `${targetWasmType === "f32" ? "f32" : "f64"}.const 3.141592653589793`;
      }
      if (obj === "Math" && prop === "E") {
        return `${targetWasmType === "f32" ? "f32" : "f64"}.const 2.718281828459045`;
      }
    }
    return null;
  }

  private hasNodeChildText(node: ModelScriptCstNode, targetText: string): boolean {
    for (let i = 0; i < node.childCount; i++) {
      if (node.child(i)?.text === targetText) return true;
    }
    return false;
  }

  private stripQuotes(raw: string): string {
    const t = raw.trim();
    if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) {
      return t.slice(1, -1);
    }
    return t;
  }

  private getFlworPrefix(node: ModelScriptCstNode): string {
    let id = this.flworIdMap.get(node);
    if (id === undefined) {
      id = ++this.flworCounter;
      this.flworIdMap.set(node, id);
    }
    return id === 1 ? "__flwor" : `__flwor_${id}`;
  }

  /**
   * Interns a string literal in linear memory at a 4-byte aligned static data offset:
   * `[offset+0..3: i32 byteLength, offset+4..: UTF-8 bytes + NUL]`.
   */
  private internString(rawLiteral: string): number {
    let unquoted = rawLiteral;
    if ((unquoted.startsWith('"') && unquoted.endsWith('"')) || (unquoted.startsWith("'") && unquoted.endsWith("'"))) {
      unquoted = unquoted.slice(1, -1);
    }
    const str = unquoted
      .replace(/\\n/g, "\n")
      .replace(/\\r/g, "\r")
      .replace(/\\t/g, "\t")
      .replace(/\\"/g, '"')
      .replace(/\\\\/g, "\\");

    const existing = this.stringPool.get(str);
    if (existing) return existing.offset;

    const utf8 = new TextEncoder().encode(str);
    const len = utf8.length;
    const allBytes = new Uint8Array(4 + len + 1);
    allBytes[0] = len & 0xff;
    allBytes[1] = (len >>> 8) & 0xff;
    allBytes[2] = (len >>> 16) & 0xff;
    allBytes[3] = (len >>> 24) & 0xff;
    allBytes.set(utf8, 4);
    allBytes[4 + len] = 0;

    let watData = "";
    for (const b of allBytes) {
      watData += "\\" + b.toString(16).padStart(2, "0");
    }

    const offset = Math.ceil(this.nextDataOffset / 4) * 4;
    this.nextDataOffset = offset + allBytes.length;
    this.stringPool.set(str, { offset, byteLength: len, watData });
    return offset;
  }

  /**
   * Extracts `{ key, valueNode }` entries from an `ObjectLiteral` CST node.
   */
  private extractObjectFields(node: ModelScriptCstNode): { key: string; valueNode: ModelScriptCstNode }[] {
    const fields: { key: string; valueNode: ModelScriptCstNode }[] = [];
    for (let i = 0; i < node.childCount; i++) {
      const c = node.child(i);
      if (c?.type === "ObjectField") {
        const keyNode = c.childForFieldName?.("key") ?? c.childForFieldName?.("shorthand");
        const valNode = c.childForFieldName?.("value") ?? c.childForFieldName?.("shorthand");
        if (keyNode?.text && valNode) {
          fields.push({ key: keyNode.text, valueNode: valNode });
        }
      }
    }
    return fields;
  }

  /**
   * Matches an `ObjectLiteral` against a declared struct layout or synthesizes an anonymous layout.
   */
  private getOrCreateObjectStructLayout(
    node: ModelScriptCstNode,
    semanticTypes: Map<string, ModelScriptType>,
  ): StructLayout {
    const objFields = this.extractObjectFields(node);
    const fieldKeys = objFields.map((f) => f.key);

    for (const layout of this.structLayouts.values()) {
      if (
        layout.fields.length === fieldKeys.length &&
        fieldKeys.every((k) => layout.fields.some((lf) => lf.name === k))
      ) {
        return layout;
      }
    }

    const synthName = `__obj_${fieldKeys.join("_") || "empty"}`;
    const existing = this.structLayouts.get(synthName);
    if (existing) return existing;

    const fields: StructFieldLayout[] = [];
    let currentOffset = 0;
    let maxAlign = 1;

    for (const ofield of objFields) {
      let fType = this.inferSemanticTypeFromValue(ofield.valueNode, semanticTypes);
      if (fType.kind === "unknown") fType = { kind: "i32" };
      const { size, align } = getTypeSizeAndAlign(fType);
      if (align > maxAlign) maxAlign = align;
      if (currentOffset % align !== 0) {
        currentOffset += align - (currentOffset % align);
      }
      fields.push({
        name: ofield.key,
        type: fType,
        size,
        offset: currentOffset,
        alignment: align,
      });
      currentOffset += size;
    }

    if (maxAlign > 1 && currentOffset % maxAlign !== 0) {
      currentOffset += maxAlign - (currentOffset % maxAlign);
    }

    const layout: StructLayout = {
      name: synthName,
      totalSize: Math.max(8, currentOffset),
      alignment: maxAlign,
      fields,
    };
    this.structLayouts.set(synthName, layout);
    return layout;
  }

  /**
   * Emits a complete WebAssembly Text Format (`.wat`) module string from a parsed CST root node.
   */
  emitWat(rawRootNode: ModelScriptCstNode): string {
    const rootNode = unwrapNode(rawRootNode);
    this.loopCounter = 0;
    this.switchCounter = 0;
    this.switchIdMap = new WeakMap();
    this.controlStack = [];
    this.flworCounter = 0;
    this.flworIdMap = new WeakMap();
    this.structLayouts.clear();
    this.fnReturnTypes.clear();
    this.fnParamTypes.clear();
    this.moduleGlobals.clear();
    this.hostImports.clear();
    this.stringPool.clear();
    this.nextDataOffset = 64;
    this.queries.clear();
    this.activePrefix = "";
    this.activeFnRenameMap.clear();
    this.activeGlobalRenameMap.clear();
    this.activeStructRenameMap.clear();

    let hasExplicitExports = false;
    const hoistedGlobalNodes = new Set<ModelScriptCstNode>();

    // First pass: index struct layouts, function signatures, host imports, and module globals
    for (let i = 0; i < rootNode.childCount; i++) {
      const child = unwrapNode(rootNode.child(i));
      if (!child || child.type === ";" || child.type === "_EmptyStatement") continue;
      if (child.type === "ExportListDeclaration") {
        hasExplicitExports = true;
      } else if (child.type === "StructDeclaration") {
        if (this.hasNodeChildText(child, "export")) hasExplicitExports = true;
        const layout = this.queries.structLayout(child);
        this.structLayouts.set(layout.name, layout);
      } else if (child.type === "FunctionDeclaration") {
        if (this.hasNodeChildText(child, "export")) hasExplicitExports = true;
        const fnName = child.childForFieldName?.("name")?.text || "fn";
        const returnTypeStr = child.childForFieldName?.("returnType")?.text;
        this.fnReturnTypes.set(fnName, toWasmType(returnTypeStr || "i32"));
        this.fnParamTypes.set(fnName, this.extractParamWasmTypes(child));
      } else if (child.type === "DeclareFunctionDeclaration") {
        const fnName = child.childForFieldName?.("name")?.text || "fn";
        const modName = child.childForFieldName?.("module")?.text;
        const extName = child.childForFieldName?.("externalName")?.text;
        const returnTypeStr = child.childForFieldName?.("returnType")?.text;
        const retType = toWasmType(returnTypeStr || "void");
        const params = this.extractParamWasmTypes(child);
        this.fnReturnTypes.set(fnName, retType);
        this.fnParamTypes.set(fnName, params);
        const mod = modName ? this.stripQuotes(modName) : "env";
        const ext = extName ? this.stripQuotes(extName) : fnName;
        this.hostImports.set(`${mod}:${ext}`, {
          module: mod,
          externalName: ext,
          wasmName: fnName,
          params,
          returnType: retType,
        });
      } else if (child.type === "VariableDeclaration") {
        const isExported = this.hasNodeChildText(child, "export");
        if (isExported) hasExplicitExports = true;
        const name = child.childForFieldName?.("name")?.text;
        const typeStr = child.childForFieldName?.("type")?.text;
        const valNode = child.childForFieldName?.("value");
        const isConst = this.hasNodeChildText(child, "const");
        let semType: ModelScriptType = typeStr
          ? parseTypeName(typeStr)
          : this.inferSemanticTypeFromValue(valNode, new Map());
        if (semType.kind === "unknown") semType = { kind: "i32" };
        const wasmType = typeStr ? toWasmType(typeStr) : modelScriptTypeToWasm(semType);
        const constInit = this.tryEvalConstantInit(valNode, wasmType);
        if (name && constInit !== null) {
          hoistedGlobalNodes.add(child);
          this.moduleGlobals.set(name, {
            name,
            wasmName: name,
            wasmType,
            semanticType: semType,
            isConst,
            isExported,
            initExprWat: constInit,
          });
        }
      }
    }

    const functionsWat: string[] = [];
    const exportWat: string[] = [];
    const topLevelStmts: ModelScriptCstNode[] = [];
    const topLevelLocals = new Map<string, string>();
    const topLevelSemanticTypes = new Map<string, ModelScriptType>();

    // Second pass: emit named functions and gather top-level statements for synthetic $main
    for (let i = 0; i < rootNode.childCount; i++) {
      const child = unwrapNode(rootNode.child(i));
      if (!child || child.type === ";" || child.type === "_EmptyStatement") continue;

      if (child.type === "FunctionDeclaration") {
        const isExported = !hasExplicitExports || this.hasNodeChildText(child, "export");
        functionsWat.push(this.emitFunction(child, isExported));
      } else if (child.type === "ExportListDeclaration") {
        if (!child.childForFieldName?.("source")) {
          const specs = child.childForFieldName?.("specifiers");
          if (specs) {
            for (let j = 0; j < specs.childCount; j++) {
              const sp = specs.child(j);
              if (sp?.type === "ImportSpecifier") {
                const imported = sp.childForFieldName?.("imported")?.text || sp.childForFieldName?.("name")?.text;
                const local = sp.childForFieldName?.("local")?.text || imported;
                if (imported && local) {
                  if (this.moduleGlobals.has(imported)) {
                    exportWat.push(`  (export "${local}" (global $${imported}))`);
                  } else {
                    exportWat.push(`  (export "${local}" (func $${imported}))`);
                  }
                }
              }
            }
          }
        }
      } else if (
        child.type === "StructDeclaration" ||
        child.type === "ImportDeclaration" ||
        child.type === "DeclareFunctionDeclaration" ||
        hoistedGlobalNodes.has(child)
      ) {
        continue;
      } else {
        topLevelStmts.push(child);
        this.collectLocals(child, topLevelLocals, topLevelSemanticTypes);
      }
    }

    if (topLevelStmts.length > 0) {
      this.locals = new Map(topLevelLocals);
      this.localTypes = new Map(topLevelSemanticTypes);
      this.currentFnReturnType = "i32";
      const needsAlloc = topLevelStmts.some((s) => this.containsHeapAllocation(s));
      const mainLines: string[] = [];
      mainLines.push("  (func $main (result i32)");
      for (const [name, type] of topLevelLocals) {
        mainLines.push(`    (local $${name} ${type})`);
      }
      if (needsAlloc) {
        mainLines.push("    (local $__alloc_ptr i32)");
      }
      for (const stmt of topLevelStmts) {
        mainLines.push(this.emitStatement(stmt, "    "));
      }
      mainLines.push("    i32.const 0");
      mainLines.push("    return");
      mainLines.push("  )");
      mainLines.push('  (export "main" (func $main))');
      functionsWat.push(mainLines.join("\n"));
    }

    const moduleHeader = ["(module"];
    // WASM requires all imports before memory, globals, and functions
    for (const imp of this.hostImports.values()) {
      const pStr = imp.params.map((p) => `(param ${p})`).join(" ");
      const rStr = imp.returnType !== "void" ? ` (result ${imp.returnType})` : "";
      moduleHeader.push(
        `  (import "${imp.module}" "${imp.externalName}" (func $${imp.wasmName}${pStr ? " " + pStr : ""}${rStr}))`,
      );
    }
    moduleHeader.push('  (memory (export "memory") 1)');

    for (const g of this.moduleGlobals.values()) {
      const mutType = g.isConst ? g.wasmType : `(mut ${g.wasmType})`;
      moduleHeader.push(`  (global $${g.wasmName} ${mutType} (${g.initExprWat}))`);
      if (g.isExported) {
        exportWat.push(`  (export "${g.name}" (global $${g.wasmName}))`);
      }
    }

    for (const entry of this.stringPool.values()) {
      moduleHeader.push(`  (data (i32.const ${entry.offset}) "${entry.watData}")`);
    }

    if (this.containsHeapAllocation(rootNode)) {
      const initialHeapPtr = Math.max(1024, Math.ceil(this.nextDataOffset / 8) * 8);
      moduleHeader.push(`  (global $__heap_ptr (mut i32) (i32.const ${initialHeapPtr}))`);
      moduleHeader.push(
        [
          "  (func $__alloc (param $size i32) (result i32)",
          "    (local $ptr i32)",
          "    (local $new_ptr i32)",
          "    local.get $size",
          "    i32.const 7",
          "    i32.add",
          "    i32.const -8",
          "    i32.and",
          "    local.set $size",
          "    global.get $__heap_ptr",
          "    local.tee $ptr",
          "    local.get $size",
          "    i32.add",
          "    local.tee $new_ptr",
          "    memory.size",
          "    i32.const 16",
          "    i32.shl",
          "    i32.gt_u",
          "    if",
          "      local.get $size",
          "      i32.const 16",
          "      i32.shr_u",
          "      i32.const 1",
          "      i32.add",
          "      memory.grow",
          "      drop",
          "    end",
          "    local.get $new_ptr",
          "    global.set $__heap_ptr",
          "    local.get $ptr",
          "  )",
        ].join("\n"),
      );
    }

    return [...moduleHeader, ...functionsWat, ...exportWat, ")"].join("\n");
  }

  private extractParamWasmTypes(fnNode: ModelScriptCstNode): string[] {
    const params: string[] = [];
    const paramsNode = fnNode.childForFieldName?.("parameters");
    if (paramsNode) {
      for (let i = 0; i < paramsNode.childCount; i++) {
        const param = paramsNode.child(i);
        if (param?.type === "Parameter") {
          params.push(toWasmType(param.childForFieldName?.("type")?.text));
        }
      }
    }
    return params;
  }

  /**
   * Compiles a parsed ModelScript CST root node into a binary WebAssembly module (`Uint8Array`).
   */
  async compile(rootNode: ModelScriptCstNode): Promise<Uint8Array> {
    const wat = this.emitWat(rootNode);
    const wabtModule = await wabt();
    const parsed = wabtModule.parseWat("module.wat", wat, { bulk_memory: true, sign_extension: true });
    const { buffer } = parsed.toBinary({});
    return buffer;
  }

  /**
   * Emits a unified WebAssembly Text Format (`.wat`) module linking a multi-file `ModuleGraph`.
   */
  emitWatProject(graph: ModuleGraph): string {
    this.loopCounter = 0;
    this.switchCounter = 0;
    this.switchIdMap = new WeakMap();
    this.controlStack = [];
    this.flworCounter = 0;
    this.flworIdMap = new WeakMap();
    this.structLayouts.clear();
    this.fnReturnTypes.clear();
    this.fnParamTypes.clear();
    this.moduleGlobals.clear();
    this.hostImports.clear();
    this.stringPool.clear();
    this.nextDataOffset = 64;
    this.queries.clear();
    this.activePrefix = "";
    this.activeFnRenameMap.clear();
    this.activeGlobalRenameMap.clear();
    this.activeStructRenameMap.clear();

    const hoistedGlobalNodes = new Set<ModelScriptCstNode>();
    const modDeclareRenameMaps = new Map<string, Map<string, string>>();

    // First pass across all modules in topological order
    for (const mod of graph.modules) {
      const declRename = new Map<string, string>();
      modDeclareRenameMaps.set(mod.id, declRename);

      for (const [sName, sNode] of mod.structs) {
        const layout = this.queries.structLayout(sNode);
        this.structLayouts.set(`${mod.prefix}${sName}`, layout);
      }

      for (const [fnName, fnNode] of mod.functions) {
        const wasmFnName = `${mod.prefix}${fnName}`;
        const returnTypeStr = fnNode.childForFieldName?.("returnType")?.text;
        this.fnReturnTypes.set(wasmFnName, toWasmType(returnTypeStr || "i32"));
        this.fnParamTypes.set(wasmFnName, this.extractParamWasmTypes(fnNode));
      }

      for (const [fnName, declNode] of mod.declareFunctions) {
        const modName = declNode.childForFieldName?.("module")?.text;
        const extName = declNode.childForFieldName?.("externalName")?.text;
        const returnTypeStr = declNode.childForFieldName?.("returnType")?.text;
        const retType = toWasmType(returnTypeStr || "void");
        const params = this.extractParamWasmTypes(declNode);
        const extMod = modName ? this.stripQuotes(modName) : "env";
        const extFn = extName ? this.stripQuotes(extName) : fnName;
        const key = `${extMod}:${extFn}`;
        let imp = this.hostImports.get(key);
        if (!imp) {
          imp = {
            module: extMod,
            externalName: extFn,
            wasmName: `__ext_${extMod.replace(/[^a-zA-Z0-9_]/g, "_")}_${extFn.replace(/[^a-zA-Z0-9_]/g, "_")}`,
            params,
            returnType: retType,
          };
          this.hostImports.set(key, imp);
        }
        declRename.set(fnName, imp.wasmName);
        this.fnReturnTypes.set(imp.wasmName, retType);
        this.fnParamTypes.set(imp.wasmName, params);
      }

      for (const [vName, vNode] of mod.variables) {
        const typeStr = vNode.childForFieldName?.("type")?.text;
        const valNode = vNode.childForFieldName?.("value");
        const isConst = this.hasNodeChildText(vNode, "const");
        let semType: ModelScriptType = typeStr
          ? parseTypeName(typeStr)
          : this.inferSemanticTypeFromValue(valNode, new Map());
        if (semType.kind === "unknown") semType = { kind: "i32" };
        const wasmType = typeStr ? toWasmType(typeStr) : modelScriptTypeToWasm(semType);
        const constInit = this.tryEvalConstantInit(valNode, wasmType);
        if (constInit !== null) {
          hoistedGlobalNodes.add(vNode);
          const wasmGlobalName = `${mod.prefix}${vName}`;
          this.moduleGlobals.set(wasmGlobalName, {
            name: vName,
            wasmName: wasmGlobalName,
            wasmType,
            semanticType: semType,
            isConst,
            isExported: false, // Entry exports emitted explicitly below
            initExprWat: constInit,
          });
        }
      }
    }

    const functionsWat: string[] = [];
    const exportWat: string[] = [];
    const topLevelStmts: Array<{ mod: (typeof graph.modules)[number]; stmt: ModelScriptCstNode }> = [];
    const topLevelLocals = new Map<string, string>();
    const topLevelSemanticTypes = new Map<string, ModelScriptType>();

    // Second pass: emit each module's functions using its resolved import maps
    for (const mod of graph.modules) {
      this.activePrefix = mod.prefix;
      this.activeFnRenameMap = new Map(modDeclareRenameMaps.get(mod.id) ?? []);
      this.activeGlobalRenameMap = new Map();
      this.activeStructRenameMap = new Map();

      for (const [localName, target] of mod.resolvedImports) {
        if (target.kind === "function") {
          this.activeFnRenameMap.set(localName, target.wasmName);
        } else if (target.kind === "global") {
          this.activeGlobalRenameMap.set(localName, target.wasmName);
        } else if (target.kind === "struct") {
          this.activeStructRenameMap.set(localName, target.wasmName);
        }
      }

      for (let i = 0; i < mod.rootNode.childCount; i++) {
        const child = unwrapNode(mod.rootNode.child(i));
        if (!child || child.type === ";" || child.type === "_EmptyStatement") continue;
        if (child.type === "FunctionDeclaration") {
          functionsWat.push(this.emitFunction(child, false));
        } else if (
          child.type === "StructDeclaration" ||
          child.type === "ImportDeclaration" ||
          child.type === "ExportListDeclaration" ||
          child.type === "DeclareFunctionDeclaration" ||
          hoistedGlobalNodes.has(child)
        ) {
          continue;
        } else {
          topLevelStmts.push({ mod, stmt: child });
          this.collectLocals(child, topLevelLocals, topLevelSemanticTypes);
        }
      }
    }

    if (topLevelStmts.length > 0) {
      this.locals = new Map(topLevelLocals);
      this.localTypes = new Map(topLevelSemanticTypes);
      this.currentFnReturnType = "i32";
      const needsAlloc = topLevelStmts.some(({ stmt }) => this.containsHeapAllocation(stmt));
      const mainLines: string[] = [];
      mainLines.push("  (func $main (result i32)");
      for (const [name, type] of topLevelLocals) {
        mainLines.push(`    (local $${name} ${type})`);
      }
      if (needsAlloc) {
        mainLines.push("    (local $__alloc_ptr i32)");
      }
      for (const { mod, stmt } of topLevelStmts) {
        this.activePrefix = mod.prefix;
        this.activeFnRenameMap = new Map(modDeclareRenameMaps.get(mod.id) ?? []);
        this.activeGlobalRenameMap = new Map();
        this.activeStructRenameMap = new Map();
        for (const [localName, target] of mod.resolvedImports) {
          if (target.kind === "function") this.activeFnRenameMap.set(localName, target.wasmName);
          else if (target.kind === "global") this.activeGlobalRenameMap.set(localName, target.wasmName);
          else if (target.kind === "struct") this.activeStructRenameMap.set(localName, target.wasmName);
        }
        mainLines.push(this.emitStatement(stmt, "    "));
      }
      mainLines.push("    i32.const 0");
      mainLines.push("    return");
      mainLines.push("  )");
      exportWat.push('  (export "main" (func $main))');
      functionsWat.push(mainLines.join("\n"));
    }

    // Entry module exports
    const entryMod = graph.byId.get(graph.entryId)!;
    if (entryMod.hasExplicitExports) {
      for (const [exportedName, target] of entryMod.resolvedExports) {
        if (target.kind === "function") {
          exportWat.push(`  (export "${exportedName}" (func $${target.wasmName}))`);
        } else if (target.kind === "global") {
          exportWat.push(`  (export "${exportedName}" (global $${target.wasmName}))`);
        }
      }
    } else {
      for (const fnName of entryMod.functions.keys()) {
        exportWat.push(`  (export "${fnName}" (func $${entryMod.prefix}${fnName}))`);
      }
    }

    this.activePrefix = "";
    this.activeFnRenameMap.clear();
    this.activeGlobalRenameMap.clear();
    this.activeStructRenameMap.clear();

    const moduleHeader = ["(module"];
    for (const imp of this.hostImports.values()) {
      const pStr = imp.params.map((p) => `(param ${p})`).join(" ");
      const rStr = imp.returnType !== "void" ? ` (result ${imp.returnType})` : "";
      moduleHeader.push(
        `  (import "${imp.module}" "${imp.externalName}" (func $${imp.wasmName}${pStr ? " " + pStr : ""}${rStr}))`,
      );
    }
    moduleHeader.push('  (memory (export "memory") 1)');

    for (const g of this.moduleGlobals.values()) {
      const mutType = g.isConst ? g.wasmType : `(mut ${g.wasmType})`;
      moduleHeader.push(`  (global $${g.wasmName} ${mutType} (${g.initExprWat}))`);
    }

    for (const entry of this.stringPool.values()) {
      moduleHeader.push(`  (data (i32.const ${entry.offset}) "${entry.watData}")`);
    }

    const anyAlloc = graph.modules.some((m) => this.containsHeapAllocation(m.rootNode));
    if (anyAlloc) {
      const initialHeapPtr = Math.max(1024, Math.ceil(this.nextDataOffset / 8) * 8);
      moduleHeader.push(`  (global $__heap_ptr (mut i32) (i32.const ${initialHeapPtr}))`);
      moduleHeader.push(
        [
          "  (func $__alloc (param $size i32) (result i32)",
          "    (local $ptr i32)",
          "    (local $new_ptr i32)",
          "    local.get $size",
          "    i32.const 7",
          "    i32.add",
          "    i32.const -8",
          "    i32.and",
          "    local.set $size",
          "    global.get $__heap_ptr",
          "    local.tee $ptr",
          "    local.get $size",
          "    i32.add",
          "    local.tee $new_ptr",
          "    memory.size",
          "    i32.const 16",
          "    i32.shl",
          "    i32.gt_u",
          "    if",
          "      local.get $size",
          "      i32.const 16",
          "      i32.shr_u",
          "      i32.const 1",
          "      i32.add",
          "      memory.grow",
          "      drop",
          "    end",
          "    local.get $new_ptr",
          "    global.set $__heap_ptr",
          "    local.get $ptr",
          "  )",
        ].join("\n"),
      );
    }

    return [...moduleHeader, ...functionsWat, ...exportWat, ")"].join("\n");
  }

  /**
   * Compiles a multi-file `ModuleGraph` into a binary WebAssembly module (`Uint8Array`).
   */
  async compileProject(graph: ModuleGraph): Promise<Uint8Array> {
    const wat = this.emitWatProject(graph);
    const wabtModule = await wabt();
    const parsed = wabtModule.parseWat("module.wat", wat, { bulk_memory: true, sign_extension: true });
    const { buffer } = parsed.toBinary({});
    return buffer;
  }

  /**
   * Checks whether a CST subtree contains any `new` struct allocations, object literals,
   * array literals, or FLWOR comprehensions that require the linear-memory bump allocator.
   */
  private containsHeapAllocation(rawNode: ModelScriptCstNode | null | undefined): boolean {
    if (!rawNode) return false;
    const node = unwrapNode(rawNode);
    if (!node) return false;
    if (
      node.type === "NewExpression" ||
      node.type === "ArrayLiteral" ||
      node.type === "ObjectLiteral" ||
      node.type === "FLWORExpression"
    ) {
      return true;
    }
    for (let i = 0; i < node.childCount; i++) {
      if (this.containsHeapAllocation(node.child(i))) return true;
    }
    return false;
  }

  /**
   * Infers the semantic `ModelScriptType` of an initializer expression for local variable typing.
   */
  private inferSemanticTypeFromValue(
    rawValNode: ModelScriptCstNode | null | undefined,
    semanticTypes: Map<string, ModelScriptType>,
  ): ModelScriptType {
    const valNode = unwrapNode(rawValNode);
    if (!valNode) return { kind: "i32" };

    if (valNode.type === "NewExpression") {
      const ctor =
        valNode.childForFieldName?.("constructor")?.text ||
        valNode.childForFieldName?.("class")?.text ||
        valNode.namedChildren?.[0]?.text ||
        "AnonymousStruct";
      return { kind: "struct", name: ctor };
    }
    if (valNode.type === "ObjectLiteral") {
      const layout = this.getOrCreateObjectStructLayout(valNode, semanticTypes);
      return { kind: "struct", name: layout.name };
    }
    if (valNode.type === "STRING") {
      return { kind: "string" };
    }
    if (valNode.type === "FLWORExpression") {
      const tempTypes = new Map(semanticTypes);
      let retElemType: ModelScriptType = { kind: "i32" };
      for (let i = 0; i < valNode.childCount; i++) {
        const c = valNode.child(i);
        if (!c) continue;
        if (c.type === "ForClause") {
          const varName = c.childForFieldName?.("variable")?.text;
          const collType = this.inferSemanticTypeFromValue(c.childForFieldName?.("collection"), tempTypes);
          if (varName) {
            tempTypes.set(varName, collType.kind === "array" ? collType.element : { kind: "i32" });
          }
        } else if (c.type === "LetClause") {
          const varName = c.childForFieldName?.("variable")?.text;
          const letType = this.inferSemanticTypeFromValue(c.childForFieldName?.("value"), tempTypes);
          if (varName) {
            tempTypes.set(varName, letType);
          }
        } else if (c.type === "ReturnClause") {
          retElemType = this.inferSemanticTypeFromValue(c.childForFieldName?.("value"), tempTypes);
        }
      }
      return { kind: "array", element: retElemType };
    }
    if (valNode.type === "ArrayLiteral") {
      const elems: ModelScriptCstNode[] = [];
      for (let i = 0; i < valNode.childCount; i++) {
        const c = valNode.child(i);
        if (c?.type === "Expression") {
          elems.push(c);
        }
      }
      if (elems.length > 0) {
        return { kind: "array", element: this.inferSemanticTypeFromValue(elems[0], semanticTypes) };
      }
      return { kind: "array", element: { kind: "i32" } };
    }
    if (valNode.type === "NUMBER") {
      const text = valNode.text || "";
      return isFloatLiteral(text) ? { kind: "f64" } : { kind: "i32" };
    }
    if (valNode.type === "AsExpression") {
      const typeStr = valNode.childForFieldName?.("type")?.text;
      return typeStr ? parseTypeName(typeStr) : { kind: "i32" };
    }
    if (valNode.type === "TernaryExpression") {
      return this.inferSemanticTypeFromValue(valNode.childForFieldName?.("consequence"), semanticTypes);
    }
    if (valNode.type === "UpdateExpression") {
      return this.inferSemanticTypeFromValue(valNode.childForFieldName?.("operand"), semanticTypes);
    }
    if (valNode.type === "GenericCallExpression") {
      const callee = valNode.childForFieldName?.("callee")?.text;
      const typeArg = valNode.childForFieldName?.("typeArg")?.text;
      if (callee === "load" && typeArg) return parseTypeName(typeArg);
      if (callee === "store") return { kind: "void" };
    }
    if (valNode.type === "IDENTIFIER") {
      return (
        semanticTypes.get(valNode.text || "") ||
        this.resolveGlobalSpec(valNode.text || "")?.semanticType || { kind: "i32" }
      );
    }
    if (valNode.type === "PostfixExpression") {
      const calleeNode = unwrapNode(valNode.childForFieldName?.("callee"));
      if (calleeNode?.type === "PostfixExpression") {
        const cObj = unwrapNode(calleeNode.childForFieldName?.("object"))?.text;
        const cProp = calleeNode.childForFieldName?.("property")?.text;
        if (cObj === "Math" && cProp) {
          return cProp === "clz32" ? { kind: "i32" } : { kind: "f64" };
        }
        if (cObj === "memory" && cProp) {
          return cProp === "size" || cProp === "grow" ? { kind: "i32" } : { kind: "void" };
        }
      }
      const objNode = valNode.childForFieldName?.("object");
      const propNode = valNode.childForFieldName?.("property");
      const arrNode = valNode.childForFieldName?.("array");
      const idxNode = valNode.childForFieldName?.("index");
      if (objNode && propNode) {
        if (unwrapNode(objNode)?.text === "Math" && (propNode.text === "PI" || propNode.text === "E")) {
          return { kind: "f64" };
        }
        const field = this.resolveStructField(objNode, propNode.text || "", semanticTypes);
        if (field) return field.type;
        if (propNode.text === "length") return { kind: "i32" };
      }
      if (arrNode && idxNode) {
        const arrType = this.inferSemanticTypeFromValue(arrNode, semanticTypes);
        if (arrType.kind === "array") return arrType.element;
      }
    }
    if (valNode.type === "ParenthesizedExpression") {
      return this.inferSemanticTypeFromValue(valNode.childForFieldName?.("expression"), semanticTypes);
    }
    if (valNode.type === "UnaryExpression") {
      const op = valNode.childForFieldName?.("operator")?.text;
      if (op === "!") return { kind: "bool" };
      return this.inferSemanticTypeFromValue(valNode.childForFieldName?.("operand"), semanticTypes);
    }
    if (valNode.type === "BinaryExpression") {
      const op = valNode.childForFieldName?.("operator")?.text || "+";
      if (["==", "!=", "<", "<=", ">", ">=", "&&", "||"].includes(op)) {
        return { kind: "bool" };
      }
      const leftType = this.inferSemanticTypeFromValue(valNode.childForFieldName?.("left"), semanticTypes);
      const rightType = this.inferSemanticTypeFromValue(valNode.childForFieldName?.("right"), semanticTypes);
      if (leftType.kind === "f64" || rightType.kind === "f64") {
        return { kind: "f64" };
      }
      if (leftType.kind === "f32" || rightType.kind === "f32") {
        return { kind: "f32" };
      }
      if (leftType.kind === "u64" || rightType.kind === "u64") {
        return { kind: "u64" };
      }
      if (leftType.kind === "i64" || rightType.kind === "i64") {
        return { kind: "i64" };
      }
      if (leftType.kind === "u32" || rightType.kind === "u32") {
        return { kind: "u32" };
      }
      if (leftType.kind === "usize" || rightType.kind === "usize") {
        return { kind: "usize" };
      }
      return { kind: "i32" };
    }
    return this.queries.inferExpressionType(valNode, semanticTypes);
  }

  /**
   * Recursively scans a statement or function body to pre-collect all `VariableDeclaration`
   * and `FLWORExpression` locals and their WASM/semantic types (required at the top of a WAT `(func ...)`).
   */
  private collectLocals(
    node: ModelScriptCstNode | null | undefined,
    locals: Map<string, string>,
    semanticTypes: Map<string, ModelScriptType>,
  ): void {
    if (!node) return;
    const unwrapped = unwrapNode(node);
    if (!unwrapped) return;

    if (unwrapped.type === "VariableDeclaration") {
      const name = unwrapped.childForFieldName?.("name")?.text;
      const typeStr = unwrapped.childForFieldName?.("type")?.text;
      const valNode = unwrapped.childForFieldName?.("value");
      let semanticType: ModelScriptType = typeStr
        ? parseTypeName(typeStr)
        : this.inferSemanticTypeFromValue(valNode, semanticTypes);
      if (semanticType.kind === "unknown") {
        semanticType = { kind: "i32" };
      }
      const wasmType = typeStr ? toWasmType(typeStr) : modelScriptTypeToWasm(semanticType);
      if (name) {
        locals.set(name, wasmType);
        semanticTypes.set(name, semanticType);
      }
    } else if (unwrapped.type === "SwitchStatement") {
      const swId = this.getSwitchId(unwrapped);
      const discNode = unwrapped.childForFieldName?.("discriminant");
      const discSem = this.inferSemanticTypeFromValue(discNode, semanticTypes);
      const discWasm = modelScriptTypeToWasm(discSem);
      locals.set(`__sw_${swId}`, discWasm === "void" ? "i32" : discWasm);
    } else if (unwrapped.type === "FLWORExpression") {
      const pfx = this.getFlworPrefix(unwrapped);
      locals.set(`${pfx}_src`, "i32");
      locals.set(`${pfx}_len`, "i32");
      locals.set(`${pfx}_idx`, "i32");
      locals.set(`${pfx}_dst`, "i32");
      locals.set(`${pfx}_out_len`, "i32");

      let forIdx = 0;
      let orderByClause: ModelScriptCstNode | null = null;
      let returnClause: ModelScriptCstNode | null = null;

      for (let i = 0; i < unwrapped.childCount; i++) {
        const c = unwrapped.child(i);
        if (!c) continue;
        if (c.type === "ForClause") {
          if (forIdx >= 1) {
            locals.set(`${pfx}_src_${forIdx}`, "i32");
            locals.set(`${pfx}_len_${forIdx}`, "i32");
            locals.set(`${pfx}_idx_${forIdx}`, "i32");
          }
          forIdx++;
          const varName = c.childForFieldName?.("variable")?.text;
          const collType = this.inferSemanticTypeFromValue(c.childForFieldName?.("collection"), semanticTypes);
          const elemType: ModelScriptType = collType.kind === "array" ? collType.element : { kind: "i32" };
          if (varName) {
            locals.set(varName, modelScriptTypeToWasm(elemType));
            semanticTypes.set(varName, elemType);
          }
        } else if (c.type === "LetClause") {
          const varName = c.childForFieldName?.("variable")?.text;
          const letType = this.inferSemanticTypeFromValue(c.childForFieldName?.("value"), semanticTypes);
          if (varName) {
            locals.set(varName, modelScriptTypeToWasm(letType));
            semanticTypes.set(varName, letType);
          }
        } else if (c.type === "OrderByClause") {
          orderByClause = c;
        } else if (c.type === "ReturnClause") {
          returnClause = c;
        }
      }

      if (orderByClause && returnClause) {
        const criteriaNode = orderByClause.childForFieldName?.("criteria");
        const retValNode = returnClause.childForFieldName?.("value");
        const keySemType = this.inferSemanticTypeFromValue(criteriaNode, semanticTypes);
        const dstSemType = this.inferSemanticTypeFromValue(retValNode, semanticTypes);
        const keyWasmType = modelScriptTypeToWasm(keySemType);
        const dstWasmType = modelScriptTypeToWasm(dstSemType);
        locals.set(`${pfx}_keys`, "i32");
        locals.set(`${pfx}_sort_i`, "i32");
        locals.set(`${pfx}_sort_j`, "i32");
        locals.set(`${pfx}_tmp_key_${keyWasmType}`, keyWasmType);
        locals.set(`${pfx}_tmp_val_${dstWasmType}`, dstWasmType);
      }
    }

    for (let i = 0; i < unwrapped.childCount; i++) {
      this.collectLocals(unwrapped.child(i), locals, semanticTypes);
    }
  }

  /**
   * Emits a WAT `(func ...)` and optional `(export ...)` definition for a `FunctionDeclaration` node.
   */
  private emitFunction(node: ModelScriptCstNode, isExported = true): string {
    const name = node.childForFieldName?.("name")?.text || "fn";
    const wasmName = this.resolveFnWasmName(name);
    const paramsNode = node.childForFieldName?.("parameters");
    const returnTypeStr = node.childForFieldName?.("returnType")?.text;
    const retType = toWasmType(returnTypeStr || "i32");
    this.currentFnReturnType = retType;
    const bodyNode = node.childForFieldName?.("body");

    this.locals.clear();
    this.localTypes.clear();
    const paramsList: string[] = [];

    if (paramsNode) {
      for (let i = 0; i < paramsNode.childCount; i++) {
        const param = paramsNode.child(i);
        if (param?.type === "Parameter") {
          const pName = param.childForFieldName?.("name")?.text;
          const pTypeStr = param.childForFieldName?.("type")?.text;
          const pType = toWasmType(pTypeStr);
          if (pName) {
            this.locals.set(pName, pType);
            this.localTypes.set(pName, pTypeStr ? parseTypeName(pTypeStr) : { kind: "i32" });
            paramsList.push(`(param $${pName} ${pType})`);
          }
        }
      }
    }

    // Collect inner locals
    const fnLocals = new Map<string, string>();
    const fnSemanticTypes = new Map<string, ModelScriptType>(this.localTypes);
    this.collectLocals(bodyNode, fnLocals, fnSemanticTypes);
    for (const [pName] of this.locals) {
      fnLocals.delete(pName); // Parameters are already declared
    }
    for (const [lName, lType] of fnLocals) {
      this.locals.set(lName, lType);
    }
    for (const [lName, sType] of fnSemanticTypes) {
      this.localTypes.set(lName, sType);
    }

    const lines: string[] = [];
    const paramsStr = paramsList.length > 0 ? " " + paramsList.join(" ") : "";
    const resultStr = retType !== "void" ? ` (result ${retType})` : "";
    lines.push(`  (func $${wasmName}${paramsStr}${resultStr}`);

    for (const [lName, lType] of fnLocals) {
      lines.push(`    (local $${lName} ${lType})`);
    }
    if (this.containsHeapAllocation(bodyNode)) {
      lines.push("    (local $__alloc_ptr i32)");
    }

    if (bodyNode) {
      lines.push(this.emitBlock(bodyNode, "    "));
    }

    // Emit a fallback zero return at the end of non-void functions to satisfy WASM stack validation
    if (retType !== "void") {
      const zeroConst =
        retType === "f64"
          ? "f64.const 0"
          : retType === "f32"
            ? "f32.const 0"
            : retType === "i64"
              ? "i64.const 0"
              : "i32.const 0";
      lines.push(`    ${zeroConst}`);
      lines.push("    return");
    }

    lines.push("  )");
    if (isExported) {
      lines.push(`  (export "${name}" (func $${wasmName}))`);
    }

    return lines.join("\n");
  }

  /**
   * Emits WAT instructions for all statements inside a `BlockStatement`.
   */
  private emitBlock(blockNode: ModelScriptCstNode, indent: string): string {
    const lines: string[] = [];
    for (let i = 0; i < blockNode.childCount; i++) {
      const child = blockNode.child(i);
      if (child && child.type !== "{" && child.type !== "}" && child.type !== ";") {
        const s = this.emitStatement(child, indent);
        if (s.trim()) lines.push(s);
      }
    }
    return lines.join("\n");
  }

  /**
   * Resolves a struct field's layout (`offset`, `size`, `type`) from an object receiver expression.
   */
  private resolveStructField(
    rawObjNode: ModelScriptCstNode | null | undefined,
    propName: string,
    semanticMap: Map<string, ModelScriptType> = this.localTypes,
  ): StructFieldLayout | undefined {
    const objNode = unwrapNode(rawObjNode);
    if (objNode) {
      if (objNode.type === "IDENTIFIER") {
        const objType = semanticMap.get(objNode.text || "") ?? this.resolveGlobalSpec(objNode.text || "")?.semanticType;
        if (objType?.kind === "struct") {
          const layout = this.resolveStructLayoutByName(objType.name);
          const field = layout?.fields.find((f) => f.name === propName);
          if (field) return field;
        }
      } else if (objNode.type === "NewExpression") {
        const ctor = objNode.childForFieldName?.("constructor")?.text || "";
        const layout = this.resolveStructLayoutByName(ctor);
        const field = layout?.fields.find((f) => f.name === propName);
        if (field) return field;
      } else if (objNode.type === "ObjectLiteral") {
        const layout = this.getOrCreateObjectStructLayout(objNode, semanticMap);
        const field = layout.fields.find((f) => f.name === propName);
        if (field) return field;
      }
    }
    for (const layout of this.structLayouts.values()) {
      const field = layout.fields.find((f) => f.name === propName);
      if (field) return field;
    }
    return undefined;
  }

  /**
   * Determines the WASM element type (`"i32"`, `"i64"`, or `"f64"`) for an array expression.
   */
  private resolveArrayElementWasmType(rawArrNode: ModelScriptCstNode | null | undefined): string {
    const arrNode = unwrapNode(rawArrNode);
    if (!arrNode) return "i32";
    if (arrNode.type === "IDENTIFIER") {
      const t = this.localTypes.get(arrNode.text || "");
      if (t?.kind === "array") {
        return modelScriptTypeToWasm(t.element);
      }
    } else if (arrNode.type === "ArrayLiteral") {
      for (let i = 0; i < arrNode.childCount; i++) {
        const c = arrNode.child(i);
        if (c?.type === "Expression") {
          return this.exprType(c);
        }
      }
    } else if (arrNode.type === "FLWORExpression") {
      for (let i = 0; i < arrNode.childCount; i++) {
        const c = arrNode.child(i);
        if (c?.type === "ReturnClause") {
          return this.exprType(c.childForFieldName?.("value"));
        }
      }
    }
    return "i32";
  }

  /**
   * Emits WAT instructions for a single statement node (declarations, assignments,
   * returns, conditionals, and structured `block`/`loop` control flow).
   */
  private emitStatement(rawNode: ModelScriptCstNode | null | undefined, indent: string): string {
    const node = unwrapNode(rawNode);
    if (!node) return "";

    switch (node.type) {
      case "BlockStatement":
        return this.emitBlock(node, indent);

      case "VariableDeclaration": {
        const name = node.childForFieldName?.("name")?.text;
        const valNode = node.childForFieldName?.("value");
        if (name && valNode) {
          const targetWasmType = this.locals.get(name) || this.exprType(valNode);
          const valWat = this.emitExpressionAs(valNode, targetWasmType);
          return `${indent}${valWat}\n${indent}local.set $${name}`;
        }
        return "";
      }

      case "AssignmentStatement":
      case "ForUpdate": {
        const targetNode = unwrapNode(node.childForFieldName?.("target"));
        const opNode = node.childForFieldName?.("operator");
        const valNode = node.childForFieldName?.("value");
        const op = opNode?.text || "=";

        if (targetNode?.type === "PostfixExpression") {
          const objNode = targetNode.childForFieldName?.("object");
          const propNode = targetNode.childForFieldName?.("property");
          const arrNode = targetNode.childForFieldName?.("array");
          const idxNode = targetNode.childForFieldName?.("index");

          // Struct field store at computed static byte offset
          if (objNode && propNode) {
            const field = this.resolveStructField(objNode, propNode.text || "");
            const fieldWasmType = field ? modelScriptTypeToWasm(field.type) : this.exprType(valNode);
            const offset = field ? field.offset : 0;
            const storeInstr = field ? storeInstrForType(field.type) : `${fieldWasmType}.store`;
            return `${indent}${this.emitExpression(objNode)}\n${indent}${this.emitExpressionAs(valNode, fieldWasmType)}\n${indent}${storeInstr} offset=${offset}`;
          }
          // Array element store (8-byte header holds length + padding; elements start at offset=8)
          if (arrNode && idxNode) {
            const elemWasmType = this.resolveArrayElementWasmType(arrNode);
            const elemSize = elemWasmType === "f64" || elemWasmType === "i64" ? 8 : 4;
            const storeInstr = `${elemWasmType}.store`;
            return [
              `${indent}${this.emitExpression(arrNode)}`,
              `${indent}${this.emitExpression(idxNode)}`,
              `${indent}i32.const ${elemSize}`,
              `${indent}i32.mul`,
              `${indent}i32.add`,
              `${indent}${this.emitExpressionAs(valNode, elemWasmType)}`,
              `${indent}${storeInstr} offset=8`,
            ].join("\n");
          }
        }

        const targetName = targetNode?.text || "";
        const isLocal = this.locals.has(targetName);
        const globalSpec = !isLocal ? this.resolveGlobalSpec(targetName) : undefined;
        const targetWasmType = isLocal
          ? this.locals.get(targetName)!
          : globalSpec
            ? globalSpec.wasmType
            : this.exprType(valNode);
        const targetSemType = isLocal ? this.localTypes.get(targetName) : globalSpec?.semanticType;
        const getInstr = globalSpec ? `global.get $${globalSpec.wasmName}` : `local.get $${targetName}`;
        const setInstr = globalSpec ? `global.set $${globalSpec.wasmName}` : `local.set $${targetName}`;
        const valWat = this.emitExpressionAs(valNode, targetWasmType);
        if (op !== "=") {
          const isFloat = targetWasmType === "f64" || targetWasmType === "f32";
          const isUnsigned =
            targetSemType?.kind === "u8" ||
            targetSemType?.kind === "u16" ||
            targetSemType?.kind === "u32" ||
            targetSemType?.kind === "u64" ||
            targetSemType?.kind === "usize";
          const prefix = targetWasmType;
          let instr = `${prefix}.add`;
          switch (op) {
            case "+=":
              instr = `${prefix}.add`;
              break;
            case "-=":
              instr = `${prefix}.sub`;
              break;
            case "*=":
              instr = `${prefix}.mul`;
              break;
            case "/=":
              instr = isFloat ? `${prefix}.div` : isUnsigned ? `${prefix}.div_u` : `${prefix}.div_s`;
              break;
            case "%=":
              instr = isUnsigned ? `${prefix}.rem_u` : `${prefix}.rem_s`;
              break;
            case "&=":
              instr = `${prefix}.and`;
              break;
            case "|=":
              instr = `${prefix}.or`;
              break;
            case "^=":
              instr = `${prefix}.xor`;
              break;
            case "<<=":
              instr = `${prefix}.shl`;
              break;
            case ">>=":
              instr = isUnsigned ? `${prefix}.shr_u` : `${prefix}.shr_s`;
              break;
            case ">>>=":
              instr = `${prefix}.shr_u`;
              break;
          }
          return `${indent}${getInstr}\n${indent}${valWat}\n${indent}${instr}\n${indent}${setInstr}`;
        }
        return `${indent}${valWat}\n${indent}${setInstr}`;
      }

      case "ReturnStatement": {
        const valNode = node.childForFieldName?.("value");
        if (valNode) {
          const valWat =
            this.currentFnReturnType !== "void"
              ? this.emitExpressionAs(valNode, this.currentFnReturnType)
              : this.emitExpression(valNode);
          return `${indent}${valWat}\n${indent}return`;
        }
        return `${indent}return`;
      }

      case "BreakStatement": {
        const top = this.controlStack[this.controlStack.length - 1];
        return top ? `${indent}br ${top.breakLabel}` : "";
      }

      case "ContinueStatement": {
        for (let i = this.controlStack.length - 1; i >= 0; i--) {
          const entry = this.controlStack[i]!;
          if (entry.continueLabel) {
            return `${indent}br ${entry.continueLabel}`;
          }
        }
        return "";
      }

      case "SwitchStatement": {
        const swId = this.getSwitchId(node);
        const discNode = node.childForFieldName?.("discriminant");
        const discWasmType = this.locals.get(`__sw_${swId}`) || this.exprType(discNode);
        const cases: ModelScriptCstNode[] = [];
        for (let i = 0; i < node.childCount; i++) {
          const c = node.child(i);
          if (c?.type === "SwitchCase") cases.push(c);
        }
        if (cases.length === 0) {
          return `${indent}${this.emitExpression(discNode)}\n${indent}drop`;
        }

        const lines: string[] = [];
        lines.push(`${indent}${this.emitExpressionAs(discNode, discWasmType)}`);
        lines.push(`${indent}local.set $__sw_${swId}`);

        const endLabel = `$sw_end_${swId}`;
        lines.push(`${indent}block ${endLabel}`);
        for (let i = cases.length - 1; i >= 0; i--) {
          lines.push(`${indent}  block $sw_c_${i}_${swId}`);
        }

        // Dispatch comparisons
        let defaultIdx = -1;
        for (let i = 0; i < cases.length; i++) {
          const c = cases[i]!;
          const isDefault = c.child(0)?.text === "default";
          const testNode = isDefault ? null : c.childForFieldName?.("test");
          if (testNode) {
            lines.push(`${indent}    local.get $__sw_${swId}`);
            lines.push(`${indent}    ${this.emitExpressionAs(testNode, discWasmType)}`);
            lines.push(`${indent}    ${discWasmType}.eq`);
            lines.push(`${indent}    br_if $sw_c_${i}_${swId}`);
          } else {
            defaultIdx = i;
          }
        }
        lines.push(`${indent}    br ${defaultIdx >= 0 ? `$sw_c_${defaultIdx}_${swId}` : endLabel}`);

        this.controlStack.push({ breakLabel: endLabel });
        for (let i = 0; i < cases.length; i++) {
          lines.push(`${indent}  end`);
          const c = cases[i]!;
          for (let j = 0; j < c.childCount; j++) {
            const st = c.child(j);
            if (st?.type === "Statement") {
              const sWat = this.emitStatement(st, indent + "  ");
              if (sWat.trim()) lines.push(sWat);
            }
          }
        }
        this.controlStack.pop();
        lines.push(`${indent}end`);
        return lines.join("\n");
      }

      case "IfStatement": {
        const condNode = node.childForFieldName?.("condition");
        const consNode = node.childForFieldName?.("consequence");
        const altNode = node.childForFieldName?.("alternative");
        const condWat = this.emitExpression(condNode);

        const lines: string[] = [];
        lines.push(`${indent}${condWat}`);
        lines.push(`${indent}if`);
        lines.push(this.emitStatement(consNode, indent + "  "));
        if (altNode) {
          lines.push(`${indent}else`);
          lines.push(this.emitStatement(altNode, indent + "  "));
        }
        lines.push(`${indent}end`);
        return lines.join("\n");
      }

      case "WhileStatement": {
        // Lower while loop into a WASM outer `block` (break target) and inner `loop` (continue target)
        const loopId = ++this.loopCounter;
        const condNode = node.childForFieldName?.("condition");
        const bodyNode = node.childForFieldName?.("body");
        const condWat = this.emitExpression(condNode);

        const lines: string[] = [];
        lines.push(`${indent}block $b_${loopId}`);
        lines.push(`${indent}  loop $l_${loopId}`);
        lines.push(`${indent}    ${condWat}`);
        lines.push(`${indent}    i32.eqz`);
        lines.push(`${indent}    br_if $b_${loopId}`);
        this.controlStack.push({ breakLabel: `$b_${loopId}`, continueLabel: `$l_${loopId}` });
        lines.push(this.emitStatement(bodyNode, indent + "    "));
        this.controlStack.pop();
        lines.push(`${indent}    br $l_${loopId}`);
        lines.push(`${indent}  end`);
        lines.push(`${indent}end`);
        return lines.join("\n");
      }

      case "ForStatement": {
        const loopId = ++this.loopCounter;
        const initNode = node.childForFieldName?.("init");
        const condNode = node.childForFieldName?.("condition");
        const updateNode = node.childForFieldName?.("update");
        const bodyNode = node.childForFieldName?.("body");

        const lines: string[] = [];
        if (initNode) {
          const initWat = this.emitStatement(initNode, indent);
          if (initWat.trim()) lines.push(initWat);
        }
        lines.push(`${indent}block $b_${loopId}`);
        lines.push(`${indent}  loop $l_${loopId}`);
        if (condNode) {
          const condWat = this.emitExpression(condNode);
          lines.push(`${indent}    ${condWat}`);
          lines.push(`${indent}    i32.eqz`);
          lines.push(`${indent}    br_if $b_${loopId}`);
        }
        if (bodyNode) {
          lines.push(`${indent}    block $c_${loopId}`);
          this.controlStack.push({ breakLabel: `$b_${loopId}`, continueLabel: `$c_${loopId}` });
          lines.push(this.emitStatement(bodyNode, indent + "      "));
          this.controlStack.pop();
          lines.push(`${indent}    end`);
        }
        if (updateNode) {
          const unwrappedUpdate = unwrapNode(updateNode);
          if (unwrappedUpdate?.type === "ForUpdate" || unwrappedUpdate?.type === "AssignmentStatement") {
            const updateWat = this.emitStatement(unwrappedUpdate, indent + "    ");
            if (updateWat.trim()) lines.push(updateWat);
          } else if (unwrappedUpdate) {
            const exprWat = this.emitExpression(unwrappedUpdate);
            const uType = this.exprType(unwrappedUpdate);
            lines.push(uType === "void" ? `${indent}    ${exprWat}` : `${indent}    ${exprWat}\n${indent}    drop`);
          }
        }
        lines.push(`${indent}    br $l_${loopId}`);
        lines.push(`${indent}  end`);
        lines.push(`${indent}end`);
        return lines.join("\n");
      }

      case "ExpressionStatement": {
        const exprNode = node.childForFieldName?.("expression");
        const exprWat = this.emitExpression(exprNode);
        if (this.exprType(exprNode) === "void") {
          return `${indent}${exprWat}`;
        }
        return `${indent}${exprWat}\n${indent}drop`;
      }

      default:
        return "";
    }
  }

  private extractArgValueNodes(argsNode: ModelScriptCstNode | null | undefined): ModelScriptCstNode[] {
    const args: ModelScriptCstNode[] = [];
    if (argsNode) {
      for (let i = 0; i < argsNode.childCount; i++) {
        const arg = argsNode.child(i);
        if (arg?.type === "Argument") {
          args.push(arg.childForFieldName?.("value") || arg);
        }
      }
    }
    return args;
  }

  private inferMathCallWasmType(fnName: string, argNodes: ModelScriptCstNode[]): string {
    if (fnName === "clz32") return "i32";
    if (["abs", "min", "max"].includes(fnName) && argNodes.length > 0) {
      const types = argNodes.map((a) => this.exprType(a));
      if (types.every((t) => t === "i32")) return "i32";
      if (types.every((t) => t === "f32")) return "f32";
    }
    if (["sqrt", "floor", "ceil", "trunc", "round"].includes(fnName) && argNodes.length > 0) {
      if (this.exprType(argNodes[0]) === "f32") return "f32";
    }
    return "f64";
  }

  /**
   * Infers the semantic `ModelScriptType` of an expression using `ModelScriptQueryEngine`
   * and the active lexical scope's semantic type map.
   */
  private semanticType(rawNode: ModelScriptCstNode | null | undefined): ModelScriptType {
    const node = unwrapNode(rawNode);
    if (!node) return { kind: "i32" };
    if (node.type === "AsExpression") {
      const typeStr = node.childForFieldName?.("type")?.text;
      return typeStr ? parseTypeName(typeStr) : { kind: "i32" };
    }
    if (node.type === "TernaryExpression") {
      return this.semanticType(node.childForFieldName?.("consequence"));
    }
    if (node.type === "UpdateExpression") {
      return this.semanticType(node.childForFieldName?.("operand"));
    }
    if (node.type === "GenericCallExpression") {
      const callee = node.childForFieldName?.("callee")?.text;
      const typeArg = node.childForFieldName?.("typeArg")?.text;
      if (callee === "load" && typeArg) return parseTypeName(typeArg);
      if (callee === "store") return { kind: "void" };
    }
    if (node.type === "IDENTIFIER") {
      const name = node.text || "";
      if (this.localTypes.has(name)) return this.localTypes.get(name)!;
      const g = this.resolveGlobalSpec(name);
      if (g) return g.semanticType;
    }
    if (node.type === "PostfixExpression") {
      const objNode = node.childForFieldName?.("object");
      const propNode = node.childForFieldName?.("property");
      if (objNode && propNode) {
        if (unwrapNode(objNode)?.text === "Math" && (propNode.text === "PI" || propNode.text === "E")) {
          return { kind: "f64" };
        }
        if (propNode.text === "length") return { kind: "i32" };
        const field = this.resolveStructField(objNode, propNode.text || "");
        if (field) return field.type;
      }
    }
    const queried = this.queries.inferExpressionType(node, this.localTypes);
    if (queried.kind !== "unknown") return queried;
    return this.inferSemanticTypeFromValue(node, this.localTypes);
  }

  /**
   * Computes the resulting WASM stack value type (`"i32"`, `"i64"`, `"f32"`, `"f64"`, or `"void"`) of an expression node.
   */
  private exprType(rawNode: ModelScriptCstNode | null | undefined): string {
    const node = unwrapNode(rawNode);
    if (!node) return "i32";

    if (node.type === "NUMBER") {
      const text = node.text || "";
      return isFloatLiteral(text) ? "f64" : "i32";
    }
    if (node.type === "IDENTIFIER") {
      const name = node.text || "";
      return this.locals.get(name) || this.resolveGlobalSpec(name)?.wasmType || "i32";
    }
    if (node.type === "AsExpression") {
      return toWasmType(node.childForFieldName?.("type")?.text || "i32");
    }
    if (node.type === "TernaryExpression") {
      const cType = this.exprType(node.childForFieldName?.("consequence"));
      const aType = this.exprType(node.childForFieldName?.("alternative"));
      if (cType === "f64" || aType === "f64") return "f64";
      if (cType === "f32" || aType === "f32") return "f32";
      if (cType === "i64" || aType === "i64") return "i64";
      return cType;
    }
    if (node.type === "UpdateExpression") {
      return this.exprType(node.childForFieldName?.("operand"));
    }
    if (node.type === "GenericCallExpression") {
      const callee = node.childForFieldName?.("callee")?.text;
      const typeArg = node.childForFieldName?.("typeArg")?.text;
      if (callee === "load") return toWasmType(typeArg || "i32");
      if (callee === "store") return "void";
      return "i32";
    }
    if (node.type === "UnaryExpression") {
      const op = node.childForFieldName?.("operator")?.text;
      if (op === "!") return "i32";
      return this.exprType(node.childForFieldName?.("operand"));
    }
    if (node.type === "BinaryExpression") {
      const op = node.childForFieldName?.("operator")?.text || "+";
      if (["==", "!=", "<", "<=", ">", ">=", "&&", "||"].includes(op)) {
        return "i32";
      }
      const left = node.childForFieldName?.("left");
      const right = node.childForFieldName?.("right");
      const lType = this.exprType(left);
      const rType = this.exprType(right);
      if (lType === "f64" || rType === "f64") return "f64";
      if (lType === "f32" || rType === "f32") return "f32";
      if (lType === "i64" || rType === "i64") return "i64";
      return "i32";
    }
    if (node.type === "PostfixExpression") {
      const calleeNode = unwrapNode(node.childForFieldName?.("callee"));
      const hasCallParen = node.children?.some((c) => c.type === "(" || c.text === "(");
      if (calleeNode && hasCallParen) {
        if (calleeNode.type === "PostfixExpression") {
          const cObj = unwrapNode(calleeNode.childForFieldName?.("object"))?.text;
          const cProp = calleeNode.childForFieldName?.("property")?.text || "";
          if (cObj === "Math") {
            const args = this.extractArgValueNodes(node.childForFieldName?.("arguments"));
            return this.inferMathCallWasmType(cProp, args);
          }
          if (cObj === "memory") {
            return cProp === "size" || cProp === "grow" ? "i32" : "void";
          }
        }
        const resolved = this.resolveFnWasmName(calleeNode.text || "");
        return this.fnReturnTypes.get(resolved) || this.fnReturnTypes.get(calleeNode.text || "") || "i32";
      }
      const objNode = node.childForFieldName?.("object");
      const propNode = node.childForFieldName?.("property");
      if (objNode && propNode) {
        if (unwrapNode(objNode)?.text === "Math" && (propNode.text === "PI" || propNode.text === "E")) {
          return "f64";
        }
        if (propNode.text === "length") return "i32";
        const field = this.resolveStructField(objNode, propNode.text || "");
        return field ? modelScriptTypeToWasm(field.type) : "i32";
      }
      const arrNode = node.childForFieldName?.("array");
      const idxNode = node.childForFieldName?.("index");
      if (arrNode && idxNode) {
        return this.resolveArrayElementWasmType(arrNode);
      }
      return "i32";
    }
    if (
      node.type === "NewExpression" ||
      node.type === "ArrayLiteral" ||
      node.type === "ObjectLiteral" ||
      node.type === "FLWORExpression" ||
      node.type === "STRING"
    ) {
      return "i32";
    }
    if (node.type === "ParenthesizedExpression") {
      return this.exprType(node.childForFieldName?.("expression"));
    }
    return modelScriptTypeToWasm(this.semanticType(node));
  }

  /**
   * Emits an expression and appends numeric conversion instructions when the expression's
   * WASM value type differs from `targetWasmType`.
   */
  private emitExpressionAs(rawNode: ModelScriptCstNode | null | undefined, targetWasmType: string): string {
    const node = unwrapNode(rawNode);
    if (node?.type === "NUMBER") {
      const text = node.text || "0";
      const isFlt = isFloatLiteral(text);
      if (targetWasmType === "f32") return `f32.const ${isFlt ? text : Number(parseIntLiteral(text))}`;
      if (targetWasmType === "f64") return `f64.const ${isFlt ? text : Number(parseIntLiteral(text))}`;
      if (targetWasmType === "i64") {
        return `i64.const ${isFlt ? BigInt(Math.trunc(Number(text))) : BigInt.asIntN(64, parseIntLiteral(text))}`;
      }
      if (targetWasmType === "i32") {
        return `i32.const ${isFlt ? BigInt(Math.trunc(Number(text))) : BigInt.asIntN(32, parseIntLiteral(text))}`;
      }
    }
    const actualType = this.exprType(rawNode);
    const semType = this.semanticType(rawNode);
    const isUnsigned =
      semType.kind === "u8" ||
      semType.kind === "u16" ||
      semType.kind === "u32" ||
      semType.kind === "u64" ||
      semType.kind === "usize";
    const wat = this.emitExpression(rawNode);
    if (actualType === targetWasmType) return wat;
    if (targetWasmType === "f64" && actualType === "i32") {
      return `${wat}\n${isUnsigned ? "f64.convert_i32_u" : "f64.convert_i32_s"}`;
    }
    if (targetWasmType === "f64" && actualType === "i64") {
      return `${wat}\n${isUnsigned ? "f64.convert_i64_u" : "f64.convert_i64_s"}`;
    }
    if (targetWasmType === "f64" && actualType === "f32") {
      return `${wat}\nf64.promote_f32`;
    }
    if (targetWasmType === "f32" && actualType === "f64") {
      return `${wat}\nf32.demote_f64`;
    }
    if (targetWasmType === "f32" && actualType === "i32") {
      return `${wat}\n${isUnsigned ? "f32.convert_i32_u" : "f32.convert_i32_s"}`;
    }
    if (targetWasmType === "f32" && actualType === "i64") {
      return `${wat}\n${isUnsigned ? "f32.convert_i64_u" : "f32.convert_i64_s"}`;
    }
    if (targetWasmType === "i64" && actualType === "i32") {
      return `${wat}\n${isUnsigned ? "i64.extend_i32_u" : "i64.extend_i32_s"}`;
    }
    if (targetWasmType === "i64" && actualType === "f64") {
      return `${wat}\n${isUnsigned ? "i64.trunc_f64_u" : "i64.trunc_f64_s"}`;
    }
    if (targetWasmType === "i64" && actualType === "f32") {
      return `${wat}\n${isUnsigned ? "i64.trunc_f32_u" : "i64.trunc_f32_s"}`;
    }
    if (targetWasmType === "i32" && actualType === "i64") {
      return `${wat}\ni32.wrap_i64`;
    }
    if (targetWasmType === "i32" && actualType === "f64") {
      return `${wat}\n${isUnsigned ? "i32.trunc_f64_u" : "i32.trunc_f64_s"}`;
    }
    if (targetWasmType === "i32" && actualType === "f32") {
      return `${wat}\n${isUnsigned ? "i32.trunc_f32_u" : "i32.trunc_f32_s"}`;
    }
    return wat;
  }

  /**
   * Emits WAT stack instructions to evaluate an expression node and leave its result on the stack.
   */
  private emitExpression(rawNode: ModelScriptCstNode | null | undefined): string {
    const node = unwrapNode(rawNode);
    if (!node) return "i32.const 0";

    switch (node.type) {
      case "NUMBER": {
        const text = node.text || "0";
        if (isFloatLiteral(text)) {
          return `f64.const ${text}`;
        }
        return `i32.const ${BigInt.asIntN(32, parseIntLiteral(text))}`;
      }

      case "BOOLEAN": {
        return node.text === "true" ? "i32.const 1" : "i32.const 0";
      }

      case "STRING": {
        const offset = this.internString(node.text || '""');
        return `i32.const ${offset}`;
      }

      case "IDENTIFIER": {
        const name = node.text || "";
        if (this.locals.has(name)) {
          return `local.get $${name}`;
        }
        const g = this.resolveGlobalSpec(name);
        if (g) {
          return `global.get $${g.wasmName}`;
        }
        return `local.get $${name}`;
      }

      case "AsExpression": {
        const exprNode = node.childForFieldName?.("expression");
        const typeStr = node.childForFieldName?.("type")?.text || "i32";
        const targetSem = parseTypeName(typeStr);
        const targetWasm = modelScriptTypeToWasm(targetSem);
        const baseWat = this.emitExpressionAs(exprNode, targetWasm);
        const narrow = narrowInstructionsForType(targetSem);
        return narrow.length > 0 ? `${baseWat}\n${narrow.join("\n")}` : baseWat;
      }

      case "TernaryExpression": {
        const condNode = node.childForFieldName?.("condition");
        const consNode = node.childForFieldName?.("consequence");
        const altNode = node.childForFieldName?.("alternative");
        const resType = this.exprType(node);
        const condWat = this.emitExpressionAs(condNode, "i32");
        const consWat = this.emitExpressionAs(consNode, resType);
        const altWat = this.emitExpressionAs(altNode, resType);
        const resultClause = resType !== "void" ? ` (result ${resType})` : "";
        return `${condWat}\nif${resultClause}\n${consWat}\nelse\n${altWat}\nend`;
      }

      case "UpdateExpression": {
        const op = node.childForFieldName?.("operator")?.text || "++";
        const operandNode = unwrapNode(node.childForFieldName?.("operand"));
        const isPrefix = node.child(0)?.text === "++" || node.child(0)?.text === "--";
        const name = operandNode?.text || "";
        const isLocal = this.locals.has(name);
        const g = !isLocal ? this.resolveGlobalSpec(name) : undefined;
        const wasmType = isLocal ? this.locals.get(name)! : g ? g.wasmType : "i32";
        const addSub = op === "++" ? `${wasmType}.add` : `${wasmType}.sub`;
        const oneConst = `${wasmType}.const 1`;
        const getInstr = g ? `global.get $${g.wasmName}` : `local.get $${name}`;
        const setInstr = g ? `global.set $${g.wasmName}` : `local.set $${name}`;

        if (isPrefix) {
          if (g) {
            return `${getInstr}\n${oneConst}\n${addSub}\n${setInstr}\n${getInstr}`;
          }
          return `${getInstr}\n${oneConst}\n${addSub}\nlocal.tee $${name}`;
        }
        return `${getInstr}\n${getInstr}\n${oneConst}\n${addSub}\n${setInstr}`;
      }

      case "GenericCallExpression": {
        const callee = node.childForFieldName?.("callee")?.text || "load";
        const typeStr = node.childForFieldName?.("typeArg")?.text || "i32";
        const targetSem = parseTypeName(typeStr);
        const targetWasm = modelScriptTypeToWasm(targetSem);
        const args = this.extractArgValueNodes(node.childForFieldName?.("arguments"));

        const emitAddr = (ptrNode: ModelScriptCstNode | undefined, offsetNode: ModelScriptCstNode | undefined) => {
          const ptrWat = this.emitExpressionAs(ptrNode, "i32");
          if (!offsetNode) return { addrWat: ptrWat, constOffset: 0 };
          const unwrappedOff = unwrapNode(offsetNode);
          if (unwrappedOff?.type === "NUMBER" && !isFloatLiteral(unwrappedOff.text || "")) {
            const offVal = Number(parseIntLiteral(unwrappedOff.text || "0"));
            if (offVal >= 0) {
              return { addrWat: ptrWat, constOffset: offVal };
            }
          }
          return { addrWat: `${ptrWat}\n${this.emitExpressionAs(offsetNode, "i32")}\ni32.add`, constOffset: 0 };
        };

        if (callee === "load") {
          const { addrWat, constOffset } = emitAddr(args[0], args[1]);
          const loadInstr = loadInstrForType(targetSem);
          return constOffset > 0 ? `${addrWat}\n${loadInstr} offset=${constOffset}` : `${addrWat}\n${loadInstr}`;
        }
        // store<T>(ptr, val, offset?)
        const { addrWat, constOffset } = emitAddr(args[0], args[2]);
        const valWat = this.emitExpressionAs(args[1], targetWasm);
        const storeInstr = storeInstrForType(targetSem);
        return constOffset > 0
          ? `${addrWat}\n${valWat}\n${storeInstr} offset=${constOffset}`
          : `${addrWat}\n${valWat}\n${storeInstr}`;
      }

      case "NewExpression": {
        const ctor = node.childForFieldName?.("constructor")?.text || "";
        const layout = this.resolveStructLayoutByName(ctor);
        const argsNode = node.childForFieldName?.("arguments");
        const argValues: ModelScriptCstNode[] = [];
        if (argsNode) {
          for (let i = 0; i < argsNode.childCount; i++) {
            const arg = argsNode.child(i);
            if (arg?.type === "Argument") {
              argValues.push(arg.childForFieldName?.("value") || arg);
            }
          }
        }

        // Bump-allocate 8-byte aligned struct block in linear memory and store constructor arguments
        const rawSize = layout ? Math.max(8, layout.totalSize) : Math.max(8, argValues.length * 8);
        const alignedSize = Math.ceil(rawSize / 8) * 8;
        const instrs: string[] = [`i32.const ${alignedSize}`, "call $__alloc", "local.set $__alloc_ptr"];

        for (let i = 0; i < argValues.length; i++) {
          const argVal = argValues[i]!;
          const field = layout?.fields[i];
          const fieldWasmType = field ? modelScriptTypeToWasm(field.type) : this.exprType(argVal);
          const offset = field ? field.offset : i * 8;
          const storeInstr = field ? storeInstrForType(field.type) : `${fieldWasmType}.store`;
          instrs.push("local.get $__alloc_ptr");
          instrs.push(this.emitExpressionAs(argVal, fieldWasmType));
          instrs.push(`${storeInstr} offset=${offset}`);
        }

        instrs.push("local.get $__alloc_ptr");
        return instrs.join("\n");
      }

      case "ObjectLiteral": {
        const layout = this.getOrCreateObjectStructLayout(node, this.localTypes);
        const fieldList = this.extractObjectFields(node);
        const rawSize = Math.max(8, layout.totalSize, fieldList.length * 8);
        const alignedSize = Math.ceil(rawSize / 8) * 8;
        const instrs: string[] = [`i32.const ${alignedSize}`, "call $__alloc", "local.set $__alloc_ptr"];

        for (let i = 0; i < fieldList.length; i++) {
          const { key, valueNode } = fieldList[i]!;
          const field = layout.fields.find((f) => f.name === key) ?? layout.fields[i];
          const fieldWasmType = field ? modelScriptTypeToWasm(field.type) : this.exprType(valueNode);
          const offset = field ? field.offset : i * 8;
          const storeInstr =
            fieldWasmType === "f64"
              ? "f64.store"
              : fieldWasmType === "f32"
                ? "f32.store"
                : fieldWasmType === "i64"
                  ? "i64.store"
                  : field?.size === 1
                    ? "i32.store8"
                    : "i32.store";
          instrs.push("local.get $__alloc_ptr");
          instrs.push(this.emitExpressionAs(valueNode, fieldWasmType));
          instrs.push(`${storeInstr} offset=${offset}`);
        }

        instrs.push("local.get $__alloc_ptr");
        return instrs.join("\n");
      }

      case "ArrayLiteral": {
        const elems: ModelScriptCstNode[] = [];
        for (let i = 0; i < node.childCount; i++) {
          const c = node.child(i);
          if (c?.type === "Expression") {
            elems.push(c);
          }
        }
        const elemWasmType = elems.some((e) => this.exprType(e) === "f64")
          ? "f64"
          : elems.some((e) => this.exprType(e) === "f32")
            ? "f32"
            : elems.some((e) => this.exprType(e) === "i64")
              ? "i64"
              : "i32";
        const elemSize = elemWasmType === "f64" || elemWasmType === "i64" ? 8 : 4;
        const alignedSize = Math.ceil((8 + elems.length * elemSize) / 8) * 8;

        // Allocate array in linear memory: [offset 0: i32 length, offset 4: padding, offset 8+: elements]
        const instrs: string[] = [
          `i32.const ${alignedSize}`,
          "call $__alloc",
          "local.tee $__alloc_ptr",
          `i32.const ${elems.length}`,
          "i32.store offset=0",
        ];

        for (let i = 0; i < elems.length; i++) {
          instrs.push("local.get $__alloc_ptr");
          instrs.push(this.emitExpressionAs(elems[i], elemWasmType));
          instrs.push(`${elemWasmType}.store offset=${8 + i * elemSize}`);
        }

        instrs.push("local.get $__alloc_ptr");
        return instrs.join("\n");
      }

      case "FLWORExpression": {
        const pfx = this.getFlworPrefix(node);
        const forClauses: ModelScriptCstNode[] = [];
        const letClauses: ModelScriptCstNode[] = [];
        const whereClauses: ModelScriptCstNode[] = [];
        let orderByClause: ModelScriptCstNode | null = null;
        let returnClause: ModelScriptCstNode | null = null;

        for (let i = 0; i < node.childCount; i++) {
          const c = node.child(i);
          if (!c) continue;
          if (c.type === "ForClause") forClauses.push(c);
          else if (c.type === "LetClause") letClauses.push(c);
          else if (c.type === "WhereClause") whereClauses.push(c);
          else if (c.type === "OrderByClause") orderByClause = c;
          else if (c.type === "ReturnClause") returnClause = c;
        }

        if (forClauses.length === 0 || !returnClause) {
          return "i32.const 0";
        }

        const retValNode = returnClause.childForFieldName?.("value");
        const firstCollNode = forClauses[0]!.childForFieldName?.("collection");
        const firstSrcElemWasmType = this.resolveArrayElementWasmType(firstCollNode);
        const dstElemWasmType = retValNode ? this.exprType(retValNode) : firstSrcElemWasmType;
        const dstElemSize = dstElemWasmType === "f64" || dstElemWasmType === "i64" ? 8 : 4;
        const loopId = ++this.loopCounter;

        const instrs: string[] = [];

        // 1. Evaluate all input collections and load their lengths
        for (let k = 0; k < forClauses.length; k++) {
          const fc = forClauses[k]!;
          const collNode = fc.childForFieldName?.("collection");
          const srcLocal = k === 0 ? `${pfx}_src` : `${pfx}_src_${k}`;
          const lenLocal = k === 0 ? `${pfx}_len` : `${pfx}_len_${k}`;
          instrs.push(
            this.emitExpression(collNode),
            `local.set $${srcLocal}`,
            `local.get $${srcLocal}`,
            "i32.load offset=0",
            `local.set $${lenLocal}`,
          );
        }

        // 2. Compute maximum output capacity = product of collection lengths
        instrs.push(`local.get $${pfx}_len`);
        for (let k = 1; k < forClauses.length; k++) {
          instrs.push(`local.get $${pfx}_len_${k}`, "i32.mul");
        }
        instrs.push(
          `i32.const ${dstElemSize}`,
          "i32.mul",
          "i32.const 8",
          "i32.add",
          "call $__alloc",
          `local.set $${pfx}_dst`,
        );

        // If OrderByClause is present, allocate a parallel key buffer
        let keyWasmType = "f64";
        let keyElemSize = 8;
        let isDescending = false;
        let isKeyUnsigned = false;
        const criteriaNode = orderByClause?.childForFieldName?.("criteria") ?? null;
        if (orderByClause && criteriaNode) {
          const dirText = (orderByClause.childForFieldName?.("direction")?.text || "ascending").toLowerCase();
          isDescending = dirText === "descending" || dirText === "desc";
          const keySem = this.semanticType(criteriaNode);
          isKeyUnsigned = keySem.kind === "u32" || keySem.kind === "u64" || keySem.kind === "usize";
          keyWasmType = this.exprType(criteriaNode);
          keyElemSize = keyWasmType === "f64" || keyWasmType === "i64" ? 8 : 4;

          instrs.push(`local.get $${pfx}_len`);
          for (let k = 1; k < forClauses.length; k++) {
            instrs.push(`local.get $${pfx}_len_${k}`, "i32.mul");
          }
          instrs.push(
            `i32.const ${keyElemSize}`,
            "i32.mul",
            "i32.const 8",
            "i32.add",
            "call $__alloc",
            `local.set $${pfx}_keys`,
          );
        }

        instrs.push("i32.const 0", `local.set $${pfx}_out_len`);

        // 3. Open nested loops for each ForClause (relational Cartesian/filtered join)
        for (let k = 0; k < forClauses.length; k++) {
          const fc = forClauses[k]!;
          const varName = fc.childForFieldName?.("variable")?.text || "$x";
          const collNode = fc.childForFieldName?.("collection");
          const srcElemWasmType = this.resolveArrayElementWasmType(collNode);
          const srcElemSize = srcElemWasmType === "f64" || srcElemWasmType === "i64" ? 8 : 4;
          const srcLocal = k === 0 ? `${pfx}_src` : `${pfx}_src_${k}`;
          const lenLocal = k === 0 ? `${pfx}_len` : `${pfx}_len_${k}`;
          const idxLocal = k === 0 ? `${pfx}_idx` : `${pfx}_idx_${k}`;
          const bLabel = k === 0 ? `$flwor_b_${loopId}` : `$flwor_b_${loopId}_${k}`;
          const lLabel = k === 0 ? `$flwor_l_${loopId}` : `$flwor_l_${loopId}_${k}`;

          instrs.push(
            "i32.const 0",
            `local.set $${idxLocal}`,
            `block ${bLabel}`,
            `  loop ${lLabel}`,
            `    local.get $${idxLocal}`,
            `    local.get $${lenLocal}`,
            "    i32.ge_s",
            `    br_if ${bLabel}`,
            `    local.get $${srcLocal}`,
            `    local.get $${idxLocal}`,
            `    i32.const ${srcElemSize}`,
            "    i32.mul",
            "    i32.add",
            `    ${srcElemWasmType}.load offset=8`,
            `    local.set $${varName}`,
          );
        }

        for (const letClause of letClauses) {
          const letVarName = letClause.childForFieldName?.("variable")?.text;
          const letValNode = letClause.childForFieldName?.("value");
          if (letVarName && letValNode) {
            const letWasmType = this.locals.get(letVarName) || this.exprType(letValNode);
            instrs.push(this.emitExpressionAs(letValNode, letWasmType));
            instrs.push(`    local.set $${letVarName}`);
          }
        }

        const storeResultInstrs: string[] = [
          `      local.get $${pfx}_dst`,
          `      local.get $${pfx}_out_len`,
          `      i32.const ${dstElemSize}`,
          "      i32.mul",
          "      i32.add",
          this.emitExpressionAs(retValNode, dstElemWasmType),
          `      ${dstElemWasmType}.store offset=8`,
        ];

        if (orderByClause && criteriaNode) {
          storeResultInstrs.push(
            `      local.get $${pfx}_keys`,
            `      local.get $${pfx}_out_len`,
            `      i32.const ${keyElemSize}`,
            "      i32.mul",
            "      i32.add",
            this.emitExpressionAs(criteriaNode, keyWasmType),
            `      ${keyWasmType}.store offset=8`,
          );
        }

        storeResultInstrs.push(
          `      local.get $${pfx}_out_len`,
          "      i32.const 1",
          "      i32.add",
          `      local.set $${pfx}_out_len`,
        );

        if (whereClauses.length > 0) {
          for (const wc of whereClauses) {
            const condNode = wc.childForFieldName?.("condition");
            instrs.push(this.emitExpression(condNode));
            instrs.push("    if");
          }
          instrs.push(...storeResultInstrs);
          for (let i = 0; i < whereClauses.length; i++) {
            instrs.push("    end");
          }
        } else {
          instrs.push(...storeResultInstrs);
        }

        // 4. Close nested ForClause loops from innermost to outermost
        for (let k = forClauses.length - 1; k >= 0; k--) {
          const idxLocal = k === 0 ? `${pfx}_idx` : `${pfx}_idx_${k}`;
          const lLabel = k === 0 ? `$flwor_l_${loopId}` : `$flwor_l_${loopId}_${k}`;
          instrs.push(
            `    local.get $${idxLocal}`,
            "    i32.const 1",
            "    i32.add",
            `    local.set $${idxLocal}`,
            `    br ${lLabel}`,
            "  end",
            "end",
          );
        }

        // 5. Optional in-memory sorting when OrderByClause is present
        if (orderByClause && criteriaNode) {
          const isKeyFloat = keyWasmType === "f64" || keyWasmType === "f32";
          const cmpInstr = isDescending
            ? isKeyFloat
              ? `${keyWasmType}.lt`
              : isKeyUnsigned
                ? `${keyWasmType}.lt_u`
                : `${keyWasmType}.lt_s`
            : isKeyFloat
              ? `${keyWasmType}.gt`
              : isKeyUnsigned
                ? `${keyWasmType}.gt_u`
                : `${keyWasmType}.gt_s`;
          const tmpKeyLocal = `${pfx}_tmp_key_${keyWasmType}`;
          const tmpValLocal = `${pfx}_tmp_val_${dstElemWasmType}`;

          instrs.push(
            "i32.const 0",
            `local.set $${pfx}_sort_i`,
            `block $flwor_sb_o_${loopId}`,
            `  loop $flwor_sl_o_${loopId}`,
            `    local.get $${pfx}_sort_i`,
            `    local.get $${pfx}_out_len`,
            "    i32.ge_s",
            `    br_if $flwor_sb_o_${loopId}`,
            `    local.get $${pfx}_sort_i`,
            "    i32.const 1",
            "    i32.add",
            `    local.set $${pfx}_sort_j`,
            `    block $flwor_sb_i_${loopId}`,
            `      loop $flwor_sl_i_${loopId}`,
            `        local.get $${pfx}_sort_j`,
            `        local.get $${pfx}_out_len`,
            "        i32.ge_s",
            `        br_if $flwor_sb_i_${loopId}`,
            // Load key[i]
            `        local.get $${pfx}_keys`,
            `        local.get $${pfx}_sort_i`,
            `        i32.const ${keyElemSize}`,
            "        i32.mul",
            "        i32.add",
            `        ${keyWasmType}.load offset=8`,
            // Load key[j]
            `        local.get $${pfx}_keys`,
            `        local.get $${pfx}_sort_j`,
            `        i32.const ${keyElemSize}`,
            "        i32.mul",
            "        i32.add",
            `        ${keyWasmType}.load offset=8`,
            `        ${cmpInstr}`,
            "        if",
            // Swap keys[i] and keys[j]
            `          local.get $${pfx}_keys`,
            `          local.get $${pfx}_sort_i`,
            `          i32.const ${keyElemSize}`,
            "          i32.mul",
            "          i32.add",
            `          ${keyWasmType}.load offset=8`,
            `          local.set $${tmpKeyLocal}`,
            `          local.get $${pfx}_keys`,
            `          local.get $${pfx}_sort_i`,
            `          i32.const ${keyElemSize}`,
            "          i32.mul",
            "          i32.add",
            `          local.get $${pfx}_keys`,
            `          local.get $${pfx}_sort_j`,
            `          i32.const ${keyElemSize}`,
            "          i32.mul",
            "          i32.add",
            `          ${keyWasmType}.load offset=8`,
            `          ${keyWasmType}.store offset=8`,
            `          local.get $${pfx}_keys`,
            `          local.get $${pfx}_sort_j`,
            `          i32.const ${keyElemSize}`,
            "          i32.mul",
            "          i32.add",
            `          local.get $${tmpKeyLocal}`,
            `          ${keyWasmType}.store offset=8`,
            // Swap dst[i] and dst[j]
            `          local.get $${pfx}_dst`,
            `          local.get $${pfx}_sort_i`,
            `          i32.const ${dstElemSize}`,
            "          i32.mul",
            "          i32.add",
            `          ${dstElemWasmType}.load offset=8`,
            `          local.set $${tmpValLocal}`,
            `          local.get $${pfx}_dst`,
            `          local.get $${pfx}_sort_i`,
            `          i32.const ${dstElemSize}`,
            "          i32.mul",
            "          i32.add",
            `          local.get $${pfx}_dst`,
            `          local.get $${pfx}_sort_j`,
            `          i32.const ${dstElemSize}`,
            "          i32.mul",
            "          i32.add",
            `          ${dstElemWasmType}.load offset=8`,
            `          ${dstElemWasmType}.store offset=8`,
            `          local.get $${pfx}_dst`,
            `          local.get $${pfx}_sort_j`,
            `          i32.const ${dstElemSize}`,
            "          i32.mul",
            "          i32.add",
            `          local.get $${tmpValLocal}`,
            `          ${dstElemWasmType}.store offset=8`,
            "        end",
            `        local.get $${pfx}_sort_j`,
            "        i32.const 1",
            "        i32.add",
            `        local.set $${pfx}_sort_j`,
            `        br $flwor_sl_i_${loopId}`,
            "      end",
            "    end",
            `    local.get $${pfx}_sort_i`,
            "    i32.const 1",
            "    i32.add",
            `    local.set $${pfx}_sort_i`,
            `    br $flwor_sl_o_${loopId}`,
            "  end",
            "end",
          );
        }

        instrs.push(
          `local.get $${pfx}_dst`,
          `local.get $${pfx}_out_len`,
          "i32.store offset=0",
          `local.get $${pfx}_dst`,
        );

        return instrs.join("\n");
      }

      case "BinaryExpression": {
        const leftNode = node.childForFieldName?.("left");
        const opNode = node.childForFieldName?.("operator");
        const rightNode = node.childForFieldName?.("right");
        const op = opNode?.text || "+";

        if (op === "&&") {
          const leftWat = this.emitExpressionAs(leftNode, "i32");
          const rightWat = this.emitExpressionAs(rightNode, "i32");
          return `${leftWat}\nif (result i32)\n${rightWat}\nelse\ni32.const 0\nend`;
        }
        if (op === "||") {
          const leftWat = this.emitExpressionAs(leftNode, "i32");
          const rightWat = this.emitExpressionAs(rightNode, "i32");
          return `${leftWat}\nif (result i32)\ni32.const 1\nelse\n${rightWat}\nend`;
        }

        const leftSem = this.semanticType(leftNode);
        const rightSem = this.semanticType(rightNode);
        const leftWasm = this.exprType(leftNode);
        const rightWasm = this.exprType(rightNode);

        const isUnsigned =
          leftSem.kind === "u8" ||
          rightSem.kind === "u8" ||
          leftSem.kind === "u16" ||
          rightSem.kind === "u16" ||
          leftSem.kind === "u32" ||
          rightSem.kind === "u32" ||
          leftSem.kind === "u64" ||
          rightSem.kind === "u64" ||
          leftSem.kind === "usize" ||
          rightSem.kind === "usize";
        const isF64 = leftWasm === "f64" || rightWasm === "f64";
        const isF32 = !isF64 && (leftWasm === "f32" || rightWasm === "f32");
        const isI64 = !isF64 && !isF32 && (leftWasm === "i64" || rightWasm === "i64");
        const isBitwiseOrShift = ["%", "&", "|", "^", "<<", ">>", ">>>"].includes(op);

        const operandType = isBitwiseOrShift
          ? isI64
            ? "i64"
            : "i32"
          : isF64
            ? "f64"
            : isF32
              ? "f32"
              : isI64
                ? "i64"
                : "i32";
        const isFloat = operandType === "f64" || operandType === "f32";
        const leftWat = this.emitExpressionAs(leftNode, operandType);
        const rightWat = this.emitExpressionAs(rightNode, operandType);
        const prefix = operandType;

        let instr = "";
        switch (op) {
          case "+":
            instr = `${prefix}.add`;
            break;
          case "-":
            instr = `${prefix}.sub`;
            break;
          case "*":
            instr = `${prefix}.mul`;
            break;
          case "/":
            instr = isFloat ? `${prefix}.div` : isUnsigned ? `${prefix}.div_u` : `${prefix}.div_s`;
            break;
          case "%":
            instr = isUnsigned ? `${prefix}.rem_u` : `${prefix}.rem_s`;
            break;
          case "&":
            instr = `${prefix}.and`;
            break;
          case "|":
            instr = `${prefix}.or`;
            break;
          case "^":
            instr = `${prefix}.xor`;
            break;
          case "<<":
            instr = `${prefix}.shl`;
            break;
          case ">>":
            instr = isUnsigned ? `${prefix}.shr_u` : `${prefix}.shr_s`;
            break;
          case ">>>":
            instr = `${prefix}.shr_u`;
            break;
          case "==":
            instr = `${prefix}.eq`;
            break;
          case "!=":
            instr = `${prefix}.ne`;
            break;
          case "<":
            instr = isFloat ? `${prefix}.lt` : isUnsigned ? `${prefix}.lt_u` : `${prefix}.lt_s`;
            break;
          case "<=":
            instr = isFloat ? `${prefix}.le` : isUnsigned ? `${prefix}.le_u` : `${prefix}.le_s`;
            break;
          case ">":
            instr = isFloat ? `${prefix}.gt` : isUnsigned ? `${prefix}.gt_u` : `${prefix}.gt_s`;
            break;
          case ">=":
            instr = isFloat ? `${prefix}.ge` : isUnsigned ? `${prefix}.ge_u` : `${prefix}.ge_s`;
            break;
          default:
            instr = `${prefix}.add`;
        }

        return `${leftWat}\n${rightWat}\n${instr}`;
      }

      case "UnaryExpression": {
        const opNode = node.childForFieldName?.("operator");
        const operandNode = node.childForFieldName?.("operand");
        const op = opNode?.text || "!";
        const operandWat = this.emitExpression(operandNode);

        if (op === "!") {
          return `${operandWat}\ni32.eqz`;
        }
        if (op === "~") {
          const opType = this.exprType(operandNode);
          if (opType === "i64") {
            return `${operandWat}\ni64.const -1\ni64.xor`;
          }
          return `${operandWat}\ni32.const -1\ni32.xor`;
        }
        if (op === "-") {
          const opType = this.exprType(operandNode);
          if (opType === "f64") {
            return `${operandWat}\nf64.neg`;
          }
          if (opType === "f32") {
            return `${operandWat}\nf32.neg`;
          }
          if (opType === "i64") {
            return `i64.const 0\n${operandWat}\ni64.sub`;
          }
          return `i32.const 0\n${operandWat}\ni32.sub`;
        }
        return operandWat;
      }

      case "PostfixExpression": {
        const calleeNode = unwrapNode(node.childForFieldName?.("callee"));
        const hasCallParen = node.children?.some((c) => c.type === "(" || c.text === "(");
        if (calleeNode && hasCallParen) {
          const argNodes = this.extractArgValueNodes(node.childForFieldName?.("arguments"));

          // Built-in Math.* and memory.* intrinsics
          if (calleeNode.type === "PostfixExpression") {
            const cObj = unwrapNode(calleeNode.childForFieldName?.("object"))?.text;
            const cProp = calleeNode.childForFieldName?.("property")?.text || "";
            if (cObj === "memory") {
              if (cProp === "fill") {
                return [
                  this.emitExpressionAs(argNodes[0], "i32"),
                  this.emitExpressionAs(argNodes[1], "i32"),
                  this.emitExpressionAs(argNodes[2], "i32"),
                  "memory.fill",
                ].join("\n");
              }
              if (cProp === "copy") {
                return [
                  this.emitExpressionAs(argNodes[0], "i32"),
                  this.emitExpressionAs(argNodes[1], "i32"),
                  this.emitExpressionAs(argNodes[2], "i32"),
                  "memory.copy",
                ].join("\n");
              }
              if (cProp === "size") {
                return "memory.size";
              }
              if (cProp === "grow") {
                return `${this.emitExpressionAs(argNodes[0], "i32")}\nmemory.grow`;
              }
            }
            if (cObj === "Math") {
              const targetT = this.inferMathCallWasmType(cProp, argNodes);
              if (cProp === "clz32") {
                return `${this.emitExpressionAs(argNodes[0], "i32")}\ni32.clz`;
              }
              if (["sqrt", "floor", "ceil", "trunc", "round"].includes(cProp)) {
                const wasmOp = cProp === "round" ? "nearest" : cProp;
                return `${this.emitExpressionAs(argNodes[0], targetT)}\n${targetT}.${wasmOp}`;
              }
              if (cProp === "abs") {
                if (targetT === "i32") {
                  return `${this.emitExpressionAs(argNodes[0], "f64")}\nf64.abs\ni32.trunc_f64_s`;
                }
                return `${this.emitExpressionAs(argNodes[0], targetT)}\n${targetT}.abs`;
              }
              if (cProp === "min" || cProp === "max") {
                if (targetT === "i32") {
                  return `${this.emitExpressionAs(argNodes[0], "f64")}\n${this.emitExpressionAs(argNodes[1], "f64")}\nf64.${cProp}\ni32.trunc_f64_s`;
                }
                return `${this.emitExpressionAs(argNodes[0], targetT)}\n${this.emitExpressionAs(argNodes[1], targetT)}\n${targetT}.${cProp}`;
              }
              // Transcendental Math.* -> host import from "Math"
              const hostFn = this.registerMathImport(cProp, argNodes.length);
              const argsWat = argNodes.map((a) => this.emitExpressionAs(a, "f64"));
              return `${argsWat.length > 0 ? argsWat.join("\n") + "\n" : ""}call $${hostFn}`;
            }
          }

          const rawCallee = calleeNode.text || "fn";
          const resolvedCallee = this.resolveFnWasmName(rawCallee);
          const expectedParams = this.fnParamTypes.get(resolvedCallee) ?? this.fnParamTypes.get(rawCallee) ?? [];
          const argsWat = argNodes.map((val, idx) => {
            const pType = expectedParams[idx];
            return pType ? this.emitExpressionAs(val, pType) : this.emitExpression(val);
          });

          const argsStr = argsWat.length > 0 ? argsWat.join("\n") + "\n" : "";
          return `${argsStr}call $${resolvedCallee}`;
        }

        const objNode = node.childForFieldName?.("object");
        const propNode = node.childForFieldName?.("property");
        if (objNode && propNode) {
          const propName = propNode.text || "";
          if (unwrapNode(objNode)?.text === "Math") {
            if (propName === "PI") return "f64.const 3.141592653589793";
            if (propName === "E") return "f64.const 2.718281828459045";
          }
          const field = this.resolveStructField(objNode, propName);
          if (field) {
            const loadInstr = loadInstrForType(field.type);
            return `${this.emitExpression(objNode)}\n${loadInstr} offset=${field.offset}`;
          }
          if (propName === "length") {
            return `${this.emitExpression(objNode)}\ni32.load offset=0`;
          }
          return `${this.emitExpression(objNode)}\ni32.load offset=0`;
        }

        const arrNode = node.childForFieldName?.("array");
        const idxNode = node.childForFieldName?.("index");
        if (arrNode && idxNode) {
          const elemWasmType = this.resolveArrayElementWasmType(arrNode);
          const elemSize = elemWasmType === "f64" || elemWasmType === "i64" ? 8 : 4;
          const loadInstr = `${elemWasmType}.load`;
          return [
            this.emitExpression(arrNode),
            this.emitExpression(idxNode),
            `i32.const ${elemSize}`,
            "i32.mul",
            "i32.add",
            `${loadInstr} offset=8`,
          ].join("\n");
        }

        return "i32.const 0";
      }

      case "ParenthesizedExpression": {
        const inner = node.childForFieldName?.("expression");
        return this.emitExpression(inner);
      }

      default:
        return "i32.const 0";
    }
  }
}
