// SPDX-License-Identifier: AGPL-3.0-or-later

import { existsSync, readFileSync } from "node:fs";
import path, { join } from "node:path";
import type { Argv, CommandModule } from "yargs";

import { CliError } from "../util/cli-error.js";
import { LanguageResolver } from "../util/language-registry.js";

export interface ParseArgs {
  file: string;
  encoding?: string | undefined;
  language?: string | undefined;
}

interface RawSExprNode {
  getTypeId(): number;
  getPtr(): number;
  getFirstChild(): RawSExprNode | null;
  getNextSibling(): RawSExprNode | null;
}

export const Parse: CommandModule<{}, ParseArgs> = {
  command: "parse <file>",
  describe: "Parse a file using its language DSL parser (supports any registered language)",
  builder: (yargs) => {
    return yargs
      .positional("file", {
        demandOption: true,
        description: "path of file to parse",
        type: "string",
      })
      .option("language", {
        alias: "l",
        description: "Explicit language override (e.g. modelica, sysml2, scad, step, owl2, csv)",
        type: "string",
      })
      .option("encoding", {
        description: "Input encoding to use",
        type: "string",
        choices: ["utf8", "utf16le", "utf16be", "utf32le", "utf32be"],
        default: "utf8",
      }) as unknown as Argv<ParseArgs>;
  },
  handler: async (args) => {
    const cwd = process.cwd();
    const filePath = path.resolve(cwd, args.file);

    if (!existsSync(filePath)) {
      throw new CliError(`Error: File not found at ${filePath}`, {
        exitCode: 1,
        code: "FILE_NOT_FOUND",
      });
    }

    const wrapperPath = join(cwd, "build", "src-gen", "index.js");

    // Attempt universal language resolution first
    try {
      const resolved = await LanguageResolver.resolve(filePath, args.language, cwd);
      const { parser } = await resolved.loadParser();
      const rawBuf = readFileSync(filePath);
      const text =
        args.encoding === "utf16le"
          ? rawBuf.toString("utf16le")
          : args.encoding === "utf16be"
            ? new TextDecoder("utf-16be").decode(rawBuf)
            : rawBuf.toString("utf-8");
      const tree = parser.parse(text);
      if (!tree) {
        throw new CliError("Parse failed. No tree returned.", {
          exitCode: 1,
          code: "PARSE_FAILED",
        });
      }
      const rootNode = tree.rootNode as unknown as { hasError?: boolean | (() => boolean) };
      const rootHasError = Boolean(typeof rootNode.hasError === "function" ? rootNode.hasError() : rootNode.hasError);
      if (rootHasError) {
        console.error(`\n[Syntax Errors Detected in ${resolved.manifest.name}]`);
      }
      return;
    } catch (resolveErr: unknown) {
      if (resolveErr instanceof CliError) throw resolveErr;
      // If language was not in registry, fall back to local wrapperPath in cwd if present
      if (!existsSync(wrapperPath)) {
        throw new CliError(resolveErr instanceof Error ? resolveErr.message : String(resolveErr), {
          exitCode: 1,
          code: "LANGUAGE_RESOLVE_FAILED",
          cause: resolveErr,
        });
      }
    }

    // Find the .wasm file in dist/
    const distDir = join(cwd, "dist");
    let wasmFile = "";
    if (existsSync(distDir)) {
      const fs = await import("node:fs/promises");
      const files = await fs.readdir(distDir);
      wasmFile = files.find((f) => f.endsWith(".wasm")) || "";
    }

    if (!wasmFile) {
      throw new CliError(`Could not find .wasm file in ${distDir}.`, {
        exitCode: 1,
        code: "WASM_NOT_FOUND",
      });
    }
    console.log("WRAPPER PATH:", wrapperPath);
    console.log("WASM FILE:", join(distDir, wasmFile));

    const wrapperUrl = "file://" + wrapperPath.replace(/\\/g, "/");
    const { Parser, WasmRuntime, InputEncoding } = await import(wrapperUrl);

    const wasmBuffer = readFileSync(join(distDir, wasmFile));
    interface WasmMemory {
      readonly buffer: ArrayBufferLike;
    }
    interface WasmGlobal {
      Memory: new (descriptor: {
        initial: number;
        maximum?: number | undefined;
        shared?: boolean | undefined;
      }) => WasmMemory;
      Module: new (bytes: Uint8Array | ArrayBuffer) => object;
      Instance: new (
        module: object,
        importObject?: Record<string, Record<string, unknown>>,
      ) => {
        exports: Record<string, unknown>;
      };
    }
    const WA = (globalThis as unknown as { WebAssembly: WasmGlobal }).WebAssembly;
    const sharedMemory = new WA.Memory({ initial: 4000, maximum: 16000, shared: true });
    const exportedMemory: WasmMemory = sharedMemory;
    const wasmModule = new WA.Module(wasmBuffer);
    const wasmInstance = new WA.Instance(wasmModule, {
      env: {
        memory: sharedMemory,
        emitTextEdit: (op: number, len: number, start: number, end: number) => {
          console.log("DEBUG:", op, len, start, end);
        },
        abort: (msgPtr: number, filePtr: number, line: number, column: number) => {
          let msg = "WASM aborted";
          if (msgPtr && exportedMemory) {
            try {
              const mem = new Uint32Array(exportedMemory.buffer);
              const len = mem[(msgPtr - 4) >>> 2] || 0;
              const utf16 = new Uint16Array(exportedMemory.buffer, msgPtr, len >>> 1);
              msg = new TextDecoder("utf-16le").decode(utf16);
              const fileLen = mem[(filePtr - 4) >>> 2] || 0;
              const fileUtf16 = new Uint16Array(exportedMemory.buffer, filePtr, fileLen >>> 1);
              const fileName = new TextDecoder("utf-16le").decode(fileUtf16);
              msg += " at " + fileName + ":" + line + ":" + column;
            } catch (_e) {}
          }
          throw new CliError(msg, {
            exitCode: 1,
            code: "WASM_ABORT",
          });
        },
        trace: (code: number, a: number, b: number, c: number) => {
          if (code >= 60000) {
            console.log(`[TRACE] code=${code}, a=${a}, b=${b}, c=${c}`);
          }
        },
      },
      parser: {
        logInt: (val: unknown) => console.log("DEBUG_INT:", val),
      },
      engine: {
        debugLog: (cat: number, val1: number, val2: number, val3: number) => {
          if (cat >= 60000) console.log(`[DEBUG] ${cat}, ${val1}, ${val2}, ${val3}`);
        },
      },
      host: {
        runHostQuery: () => 0,
      },
    });

    const runtime = new WasmRuntime(wasmInstance.exports, exportedMemory);
    const parser = new Parser(runtime);
    const encStr = args.encoding?.toLowerCase() || "utf8";
    let encEnum = InputEncoding.UTF8;
    if (encStr === "utf16le") encEnum = InputEncoding.UTF16LE;
    if (encStr === "utf16be") encEnum = InputEncoding.UTF16BE;
    if (encStr === "utf32le") encEnum = InputEncoding.UTF32LE;
    if (encStr === "utf32be") encEnum = InputEncoding.UTF32BE;
    parser.setEncoding(encEnum);

    const textBytes = readFileSync(args.file);
    const text = textBytes.toString("utf8"); // We keep the string for printing
    let parseInput: Uint8Array | string = text;

    if (encEnum === InputEncoding.UTF16LE) {
      parseInput = new Uint8Array(text.length * 2);
      const view16 = new Uint16Array(parseInput.buffer);
      for (let i = 0; i < text.length; i++) view16[i] = text.charCodeAt(i);
    } else if (encEnum === InputEncoding.UTF16BE) {
      parseInput = new Uint8Array(text.length * 2);
      const view16 = new Uint16Array(parseInput.buffer);
      for (let i = 0; i < text.length; i++) {
        const c = text.charCodeAt(i);
        view16[i] = ((c & 0xff) << 8) | ((c >> 8) & 0xff);
      }
    } else if (encEnum === InputEncoding.UTF32LE || encEnum === InputEncoding.UTF32BE) {
      const view32 = new Uint32Array(text.length);
      let cpCount = 0;
      for (let i = 0; i < text.length; i++) {
        let c = text.codePointAt(i) || 0;
        if (encEnum === InputEncoding.UTF32BE) {
          c = ((c & 0xff) << 24) | (((c >> 8) & 0xff) << 16) | (((c >> 16) & 0xff) << 8) | ((c >> 24) & 0xff);
        }
        view32[cpCount++] = c;
        if ((text.codePointAt(i) || 0) > 0xffff) i++; // skip low surrogate
      }
      parseInput = new Uint8Array(view32.buffer, 0, cpCount * 4);
    }

    const tree = parser.parse(parseInput) as RawSExprNode | null;

    if (!tree) {
      throw new CliError("Parse failed. No tree returned.", {
        exitCode: 1,
        code: "PARSE_FAILED",
      });
    }

    const parserJsonPath = join(cwd, "build", "src-gen", "parser.json");
    let nodeNames: string[] = ["ERROR"];
    if (existsSync(parserJsonPath)) {
      const pData = JSON.parse(readFileSync(parserJsonPath, "utf8"));
      if (pData.terminals) {
        for (const t of pData.terminals) nodeNames.push(t);
      }
      if (pData.nonTerminals) {
        for (const nt of pData.nonTerminals) nodeNames.push(nt);
      }
    }

    function byteOffsetToCharOffset(byteOffset: number): number {
      if (encEnum === InputEncoding.UTF16LE || encEnum === InputEncoding.UTF16BE) {
        return Math.floor(byteOffset / 2);
      }
      if (encEnum === InputEncoding.UTF32LE || encEnum === InputEncoding.UTF32BE) {
        let bytes = 0;
        let i = 0;
        while (i < text.length && bytes < byteOffset) {
          const cp = text.codePointAt(i) || 0;
          bytes += 4;
          i += cp > 0xffff ? 2 : 1;
        }
        return i;
      }
      let bytes = 0;
      let i = 0;
      while (i < text.length && bytes < byteOffset) {
        const cp = text.codePointAt(i) || 0;
        bytes += cp < 0x80 ? 1 : cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 4;
        i += cp > 0xffff ? 2 : 1;
      }
      return i;
    }

    function getPosition(byteOffset: number): [number, number] {
      const offset = byteOffsetToCharOffset(byteOffset);
      let row = 0;
      let col = 0;
      for (let i = 0; i < offset && i < text.length; i++) {
        if (text[i] === "\n") {
          row++;
          col = 0;
        } else if (text[i] === "\r") {
          if (i + 1 < text.length && text[i + 1] === "\n") {
            continue;
          }
          row++;
          col = 0;
        } else {
          col++;
        }
      }
      return [row, col];
    }

    function toSExpr(node: RawSExprNode, currentOffset: number, depth = 0): { strs: string[]; nextOffset: number } {
      if (depth > 100) return { strs: ["(...)"], nextOffset: currentOffset };

      const typeId = node.getTypeId();
      let typeName = nodeNames[typeId] || `node_${typeId}`;
      if (typeName.startsWith("T_")) typeName = typeName.substring(2);

      const typeFlags = runtime.readU32(node.getPtr());
      const flags = typeFlags >>> 16;
      const len = runtime.readU32(node.getPtr() + 4);
      const pad = runtime.readU32(node.getPtr() + 8);
      typeName = typeName + ":" + typeId;

      const startOffset = currentOffset + pad;
      const endOffset = startOffset + len;

      const startPos = getPosition(startOffset);
      const endPos = getPosition(endOffset);

      const posStr = `[${startPos[0]}, ${startPos[1]}] - [${endPos[0]}, ${endPos[1]}]`;
      const indent = "  ".repeat(depth);

      const isInvisible = (flags & 4) !== 0;
      void isInvisible;

      let child = node.getFirstChild();

      const shouldPrint = true;

      let childStrs: string[] = [];
      let childOffset = startOffset;
      let visited = new Set<number>();

      while (child) {
        if (visited.has(child.getPtr())) {
          childStrs.push("\n" + indent + "  (CYCLE)");
          break;
        }
        visited.add(child.getPtr());

        const childResult = toSExpr(child, childOffset, shouldPrint ? depth + 1 : depth);
        for (const s of childResult.strs) {
          if (s) childStrs.push(s);
        }
        childOffset = childResult.nextOffset;

        child = child.getNextSibling();
      }

      if (!shouldPrint) {
        return { strs: childStrs, nextOffset: endOffset };
      }

      let str = `(${typeName} ${posStr}`;
      if (childStrs.length > 0) {
        for (const cs of childStrs) {
          str += "\n" + indent + "  " + cs;
        }
      }
      return { strs: [str + ")"], nextOffset: endOffset };
    }

    if (tree) {
      console.log(toSExpr(tree, 0).strs[0]);
    }
  },
};
