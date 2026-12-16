// SPDX-License-Identifier: AGPL-3.0-or-later

import { Context } from "@modelscript/modelica/context";
import {
  printArenaDAE,
  type LanguageWorkspaceIndex,
  type SymbolEntry,
  type UnifiedWorkspace,
} from "@modelscript/runtime";
import { snapshotMemory } from "@modelscript/simulate";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Argv, CommandModule } from "yargs";
import { CliError } from "../util/cli-error.js";
import { inferPrimaryModelName, resolveLanguageOption, resolveOutputPath } from "../util/cli-options.js";
import { dispatchDomainAction } from "../util/domain-dispatcher.js";
import { NodeFileSystem } from "../util/filesystem.js";
import { LanguageResolver } from "../util/language-registry.js";
import { ensureModelicaParser } from "../util/parser-bootstrap.js";
import { Profiler } from "../util/timing.js";
const require = createRequire(import.meta.url);
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export interface CompileArgs {
  name: string;
  paths?: string[] | undefined;
  output?: string | undefined;
  out?: string | undefined;
  to?: "dae" | "modelica" | "sysml2" | "sysml" | "ssp" | "fmu" | "hil" | undefined;
  model?: string | undefined;
  language?: string | undefined;
  lang?: string | undefined;
  timing?: boolean | undefined;
  "memory-profile"?: boolean | undefined;
  memoryProfile?: boolean | undefined;
  flattener?: "ts" | "wasm" | "hybrid" | "diff" | undefined;
  engine?: "legacy" | "msx" | undefined;
}

export const Compile: CommandModule<{}, CompileArgs> = {
  command: ["compile <name> [paths..]", "flatten <name> [paths..]", "convert <name> [paths..]"],
  describe:
    "Flatten or lower a Modelica, SysML v2, or domain engineering model to DAE, Modelica, SysML v2, SSP, or FMU",
  builder: ((yargs: Argv) => {
    return yargs
      .positional("name", {
        demandOption: true,
        description: "name of class to flatten, or path to a source file",
        type: "string",
      })
      .positional("paths", {
        array: true,
        demandOption: false,
        description: "paths of libraries and modules to load",
        type: "string",
      })
      .option("output", {
        alias: ["o", "out"],
        description: "output file path for compiled representation",
        type: "string",
      })
      .option("to", {
        alias: "t",
        choices: ["dae", "modelica", "sysml2", "sysml", "ssp", "fmu", "hil"],
        default: "dae",
        description: "target output representation (dae, modelica, sysml2, ssp, fmu, hil)",
        type: "string",
      })
      .option("model", {
        alias: "m",
        description: "explicit class/system name when first positional argument is a file",
        type: "string",
      })
      .option("language", {
        alias: ["l", "lang"],
        description: "explicit language ID override",
        type: "string",
      })
      .option("modelica-path", {
        alias: "L",
        description: "directories to search for Modelica libraries (colon-separated)",
        type: "string",
      })
      .option("flattener", {
        alias: "F",
        choices: ["ts", "wasm", "hybrid", "diff"],
        default: "hybrid",
        description:
          "Flattener backend: 'ts' (reference TS), 'wasm' (zero-GC kernel), 'hybrid' (WASM with TS fallback), or 'diff' (parity comparison)",
        type: "string",
      })
      .option("engine", {
        choices: ["legacy", "msx"],
        default: "legacy",
        description:
          "Compilation engine: 'legacy' (default TS/runtime) or 'msx' (native ModelScript Modelica compiler)",
        type: "string",
      })
      .option("timing", {
        description: "report timing information for each stage as JSON to stderr",
        type: "boolean",
        default: false,
      })
      .option("memory-profile", {
        description: "profile memory usage across phases and report as JSON to stderr",
        type: "boolean",
        default: false,
      });
  }) as CommandModule<{}, CompileArgs>["builder"],
  handler: async (args) => {
    const profiler = new Profiler();
    const outputPath = resolveOutputPath(args as unknown as Record<string, unknown>);
    const langOverride = resolveLanguageOption(args as unknown as Record<string, unknown>);
    const target = (args.to ?? "dae").toLowerCase();

    let paths = args.paths ? [...args.paths] : [];

    const { isMsxEngineEnabled } = await import("../lib/msx-modelica-bridge.js");
    if (isMsxEngineEnabled(args.engine)) {
      const { flattenWithMsx, fmuWithMsx, hilWithMsx, inferMsxModelicaClassName } =
        await import("../lib/msx-modelica-bridge.js");
      let filePath = paths[0];
      let className = args.model ?? args.name;
      if (!filePath && fs.existsSync(path.resolve(args.name))) {
        filePath = args.name;
        const resolved = path.resolve(filePath);
        if (fs.statSync(resolved).isFile()) {
          const sourceText = fs.readFileSync(resolved, "utf-8");
          className = args.model ?? inferMsxModelicaClassName(sourceText, filePath);
        } else {
          className = args.model ?? path.basename(resolved);
        }
      }
      if (!filePath) {
        throw new CliError("Error: Please provide at least one source file path.", {
          exitCode: 1,
          code: "MISSING_SOURCE_PATH",
        });
      }
      const libDir = paths.slice(1).find((p) => fs.existsSync(p) && fs.statSync(p).isDirectory());
      const msxOpts = {
        ...(libDir ? { libDir } : {}),
        ...(outputPath ? { outputPath: path.resolve(outputPath) } : {}),
      };
      const res =
        target === "fmu"
          ? fmuWithMsx(filePath, className, msxOpts)
          : target === "hil"
            ? hilWithMsx(filePath, className, msxOpts)
            : flattenWithMsx(filePath, className, msxOpts);
      if (!outputPath && res.stdout) {
        process.stdout.write(res.stdout);
      }
      if (args.timing) profiler.report();
      return;
    }

    // Support single-file and polyglot invocation: `msx compile model.mo` or `msx compile filter.cir --to modelica`
    if (paths.length === 0 && fs.existsSync(path.resolve(args.name))) {
      try {
        const resolved = await LanguageResolver.resolve(args.name, langOverride);
        const langId = resolved.manifest.id;
        if ((langId === "modelica" || langId === "modelscript") && target === "dae") {
          const filePath = args.name;
          const sourceText = fs.readFileSync(path.resolve(filePath), "utf-8");
          args.name = args.model ?? inferPrimaryModelName(filePath, sourceText);
          paths = [filePath];
          args.paths = paths;
        } else {
          const actionMap: Record<string, string> = {
            dae: "to-dae",
            modelica: "to-modelica",
            sysml2: "to-sysml2",
            sysml: "to-sysml2",
            ssp: "to-ssp",
            fmu: "to-fmu",
          };
          await dispatchDomainAction({
            language: langId,
            action: actionMap[target] ?? "to-dae",
            files: [args.name],
            output: outputPath,
            out: outputPath,
            extraArgs: args as unknown as Record<string, unknown>,
          });
          return;
        }
      } catch {
        // Fall through to standard Modelica flattening
      }
    }

    if (paths.length === 0) {
      throw new CliError("Error: Please provide at least one source file path.", {
        exitCode: 1,
        code: "MISSING_SOURCE_PATH",
      });
    }

    const hasSysML = paths.some((p) => p.endsWith(".sysml"));

    await ensureModelicaParser();

    const needsStdlib = args.name.startsWith("ModelScript.") || paths.some((p) => p.includes("modelscript-"));
    const context = Context.createBatch(new NodeFileSystem(), { loadStdlib: needsStdlib });
    const parser = context.getParser(".mo");

    if (args["modelica-path"]) {
      context.modelicaPath = args["modelica-path"] as string;
    }

    // Auto-load workspace `.modelscript/packages` and root package from MODELICAPATH if specified
    await context.loadWorkspacePackages();
    const rootName = args.name.split(".")[0];
    if (rootName) {
      await context.loadFromModelicaPath(rootName);
    }

    // Build mapping from absolute resolved paths to user-provided paths
    const pathMap = new Map<string, string>();
    for (const p of paths) {
      pathMap.set(path.resolve(p), p);
    }

    const memProfiles: Record<string, unknown> = {};
    let lastSnap = args.memoryProfile ? snapshotMemory(true) : null;

    let sysmlParser: { parse(text: string): { rootNode?: unknown } | null | undefined } | null = null;
    let mIdx: LanguageWorkspaceIndex | null = null;
    let sysmlIndex: LanguageWorkspaceIndex | null = null;

    if (hasSysML) {
      const { createModelicaWorkspaceIndex } = await import("@modelscript/modelica/factory");
      const { createSysML2WorkspaceIndex } = await import("@modelscript/sysml2/factory");
      mIdx = createModelicaWorkspaceIndex();
      sysmlIndex = createSysML2WorkspaceIndex();
    }

    type RegisterAstReturn = ReturnType<NonNullable<Parameters<LanguageWorkspaceIndex["register"]>[1]>>;

    profiler.start("parsing");
    for (const p of paths) {
      if (p.endsWith(".sysml")) {
        const { createWasmParser: createSysmlParser } = await import("@modelscript/dsl");
        let wasmPath: string;
        try {
          wasmPath = require.resolve("@modelscript/sysml2/parser.tables.bin");
        } catch {
          wasmPath = path.resolve(__dirname, "../../../../languages/sysml2/dist/parser.tables.bin");
        }
        if (!sysmlParser) {
          const sysmlResult = await createSysmlParser(wasmPath);
          sysmlParser = sysmlResult.parser;
        }
        const text = await import("fs/promises").then((m) => m.readFile(p, "utf-8"));
        const tree = sysmlParser.parse(text);
        const fileUri = "file://" + path.resolve(p);

        sysmlIndex?.register(fileUri, () => tree?.rootNode as unknown as RegisterAstReturn);
        (sysmlIndex as unknown as { indexCst?: (uri: string, node: unknown) => void })?.indexCst?.(
          fileUri,
          tree?.rootNode ?? tree,
        );
      } else if (p.endsWith(".mo")) {
        await context.addLibrary(p);
        if (hasSysML && mIdx) {
          const text = await import("fs/promises").then((m) => m.readFile(p, "utf-8"));
          mIdx.register(
            `file://${path.resolve(p)}`,
            () => parser.parse(text)?.rootNode as unknown as RegisterAstReturn,
          );
        }
      } else {
        await context.addLibrary(p);
      }
    }
    profiler.end("parsing");

    if (hasSysML && mIdx && sysmlIndex) {
      const { UnifiedWorkspace: UnifiedWorkspaceCtor } = await import("@modelscript/runtime");
      const { createModelicaQueryEngine } = await import("@modelscript/modelica/factory");
      const { loadEmbeddedKerMLStdlib } = await import("@modelscript/sysml2/factory");
      const sysml2LangFallback = (await import("@modelscript/sysml2/language")).default;
      const modelicaLangFallback = (await import("@modelscript/modelica/language")).default;
      if (sysmlParser) {
        loadEmbeddedKerMLStdlib(sysmlIndex, sysmlParser as unknown as Parameters<typeof loadEmbeddedKerMLStdlib>[1]);
      }
      const u = new UnifiedWorkspaceCtor();
      u.registerWorkspace("modelica", mIdx, modelicaLangFallback);

      u.registerWorkspace(
        "sysml2",
        sysmlIndex,
        sysml2LangFallback as unknown as Parameters<UnifiedWorkspace["registerWorkspace"]>[2],
      );
      await sysmlIndex.getIndexAsync();
      const unifiedDb = await u.getIndexAsync();
      const sysmlFactory = await import("@modelscript/sysml2/factory");
      u.registerParser(".mo", parser as unknown as Parameters<typeof u.registerParser>[1]);
      if (sysmlParser) {
        u.registerParser(".sysml", sysmlParser as unknown as Parameters<typeof u.registerParser>[1]);
      }

      const ensureDocument = (resId: string) => {
        const p = pathMap.get(resId.replace("file://", "")) || resId.replace("file://", "");
        if (!u.getDocumentText(resId) && !u.getDocumentText(p)) {
          try {
            const text = require("fs").readFileSync(p, "utf-8");
            u.setDocument(resId, text);
            u.setDocument(p, text);
          } catch {
            // ignore
          }
        }
      };

      const engine = createModelicaQueryEngine(
        unifiedDb,
        {
          getText: (startOffset: number, endOffset: number, entry?: SymbolEntry) => {
            if (!entry?.resourceId) return null;
            ensureDocument(entry.resourceId);
            return u.cstTextProvider ? u.cstTextProvider(startOffset, endOffset, entry) : null;
          },
          getNode: (_startOffset: number, _endOffset: number, entry?: SymbolEntry) => {
            if (!entry?.resourceId) return null;
            ensureDocument(entry.resourceId);
            return u.cstNodeProvider ? u.cstNodeProvider(entry.id) : null;
          },
        },
        undefined,
        undefined,
        sysmlFactory.queryHooks as unknown as Parameters<typeof createModelicaQueryEngine>[4],
      );
      context.setQueryEngine(engine);
    }

    if (args.memoryProfile && lastSnap) {
      const snap = snapshotMemory(true);
      memProfiles["parsing"] = { before: lastSnap, after: snap };
      lastSnap = snap;
    }

    // Flatten the model using Arena
    profiler.start("flattening");
    let arena: import("@modelscript/runtime").DAEBuilder | null = null;
    if (hasSysML && sysmlIndex && !paths.some((p) => p.endsWith(".mo"))) {
      const { createSysML2QueryEngine, SysML2DaeLowerer } = await import("@modelscript/sysml2");
      const unified = await sysmlIndex.getIndexAsync();
      const qe = createSysML2QueryEngine(unified);
      const queryDb = qe.toQueryDB();
      const primaryPath = paths.find((p) => p.endsWith(".sysml")) ?? paths[0]!;
      const primarySource = fs.readFileSync(primaryPath, "utf-8");
      arena = await SysML2DaeLowerer.lowerSystem(primarySource, undefined, {
        queryDb,
        workspaceIndex: sysmlIndex as unknown as NonNullable<
          Parameters<typeof SysML2DaeLowerer.lowerSystem>[2]
        >["workspaceIndex"],
        rootComponentName: args.model || args.name,
      });
    } else {
      arena = context.flattenArena(args.name, undefined, undefined, {
        backend: args.flattener,
      });
    }
    profiler.end("flattening");

    Context.gcBetweenPhases();

    if (args.memoryProfile && lastSnap) {
      const snap = snapshotMemory(true);
      memProfiles["flattening"] = { before: lastSnap, after: snap };
    }

    if (!arena) {
      throw new CliError(`'${args.name}' not found or had flattening errors.`, {
        exitCode: 1,
        code: "FLATTEN_FAILED",
        details: { model: args.name },
      });
    }

    // Print or write flattened output
    const text = printArenaDAE(arena);
    if (outputPath) {
      fs.writeFileSync(path.resolve(outputPath), text, "utf-8");
    } else {
      process.stdout.write(text);
    }

    if (args.memoryProfile) {
      console.error(JSON.stringify({ memory: memProfiles }, null, 2));
    }

    if (args.timing) profiler.report();
  },
};
