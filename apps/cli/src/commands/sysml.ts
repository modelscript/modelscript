// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  KparArchive,
  SysML2ContainerExporter,
  SysML2EnterpriseSyncGateway,
  SysML2ModelEvaluator,
  SysML2ModelInterchange,
  SysML2XmiInterchange,
  buildSysML2DiagramData,
  createSysML2QueryEngine,
  createSysML2WorkspaceIndex,
  evaluateSysmlRequirementsAsStl,
  formatPropagatedDomain,
  formatSysML2Value,
  generatePolyglotVerificationCertificate,
  getSysML2ErrorCodeDef,
  getSysmlParser,
  loadEmbeddedKerMLStdlib,
  optimizeSysmlObjective,
  renderSysML2DiagramText,
  verifyModelConstraints,
  type SysML2TextDiagramFormat,
  type SysmlStlEvaluationReport,
  type SysmlStlTrajectoryInput,
} from "@modelscript/sysml2";
import fs from "node:fs";
import path from "node:path";
import type { Argv, CommandModule } from "yargs";
import { CliError } from "../util/cli-error.js";

function byteToLineCol(text: string, byteOffset: number): { line: number; col: number } {
  const slice = text.slice(0, Math.max(0, byteOffset));
  const lines = slice.split("\n");
  const line = lines.length;
  const col = (lines[lines.length - 1]?.length ?? 0) + 1;
  return { line, col };
}

interface SysMLParserFacade {
  loadSource?: ((text: string) => void) | undefined;
  getDiagnostics?:
    | ((
        rootPtr: number,
        a: number,
        b: number,
        text: string,
      ) => Array<{
        code?: number | undefined;
        startOffset?: number | undefined;
        severity?: number | undefined;
        message?: string | undefined;
      }>)
    | undefined;
}

interface SysMLAstNode {
  id?: number | undefined;
  ptr?: number | undefined;
  tree?: { facade?: SysMLParserFacade | undefined } | undefined;
  hasError?: boolean | (() => boolean) | undefined;
  descendantForIndex?: ((start: number, end: number) => unknown) | undefined;
}

interface SysMLDiagnostic {
  file: string;
  line: number;
  col: number;
  code: string;
  rule?: string | undefined;
  severity: string;
  message: string;
}

interface SysMLExportArgs {
  file: string;
  format: "sysmlx" | "kpar" | "xmi" | "ssp" | "fmu";
  output?: string | undefined;
  description?: string | undefined;
  "include-stdlib"?: boolean | undefined;
}

export const SysMLExportCommand: CommandModule<{}, SysMLExportArgs> = {
  command: "export <file>",
  describe: "Export SysML v2 models to OMG interchange (.sysmlx, .kpar, .xmi), SSP containers, or FMI 3.0 FMUs",
  builder: (yargs) => {
    return yargs
      .positional("file", {
        demandOption: true,
        description: "Path to .sysml source file",
        type: "string",
      })
      .option("format", {
        alias: "f",
        description:
          "Export format (sysmlx = OMG JSON-LD, kpar = OMG KerML Project Archive, xmi = OMG XMI 2.5.1, ssp = SSP package, fmu = Monolithic FMU)",
        choices: ["sysmlx", "kpar", "xmi", "ssp", "fmu"],
        default: "sysmlx",
      })
      .option("output", {
        alias: "o",
        description: "Target output filepath",
        type: "string",
      })
      .option("description", {
        alias: "d",
        description: "System or interchange description metadata",
        type: "string",
      })
      .option("include-stdlib", {
        description: "Include KerML standard library symbols in export",
        type: "boolean",
        default: false,
      }) as unknown as Argv<SysMLExportArgs>;
  },
  handler: async (args) => {
    const filePath = path.resolve(process.cwd(), args.file);
    if (!fs.existsSync(filePath)) {
      throw new CliError(`Error: file not found: ${filePath}`, {
        exitCode: 1,
        code: "FILE_NOT_FOUND",
      });
    }

    const content = fs.readFileSync(filePath, "utf-8");
    const baseName = path.basename(filePath, path.extname(filePath));

    if (args.format === "sysmlx") {
      const outPath = args.output
        ? path.resolve(process.cwd(), args.output)
        : path.resolve(path.dirname(filePath), `${baseName}.sysmlx`);

      console.log(`\x1b[1m[SysML v2]\x1b[0m Exporting ${args.file} to OMG Model Interchange (.sysmlx)...`);
      const exportOpts: Parameters<typeof SysML2ModelInterchange.exportToSysmlx>[1] = {
        sourceUri: `file://${filePath}`,
      };
      if (args.description) exportOpts.description = args.description;
      if (args["include-stdlib"] !== undefined) exportOpts.includeStandardLibrary = args["include-stdlib"];

      const doc = await SysML2ModelInterchange.exportToSysmlx(content, exportOpts);

      fs.writeFileSync(outPath, JSON.stringify(doc, null, 2), "utf-8");
      const elementCount = doc["@graph"].length;
      console.log(`\x1b[32m✔ Successfully exported\x1b[0m ${elementCount} graph elements to ${outPath}`);
    } else if (args.format === "kpar") {
      const outPath = args.output
        ? path.resolve(process.cwd(), args.output)
        : path.resolve(path.dirname(filePath), `${baseName}.kpar`);

      console.log(`\x1b[1m[SysML v2]\x1b[0m Packaging ${args.file} into OMG .kpar archive...`);
      const archive = KparArchive.exportToKpar({
        project: {
          name: baseName,
          description: args.description || `SysML v2 Project Archive: ${baseName}`,
          version: "1.0.0",
        },
        files: {
          [path.basename(filePath)]: content,
        },
      });
      fs.writeFileSync(outPath, archive);
      console.log(
        `\x1b[32m✔ Successfully exported\x1b[0m .kpar archive to ${outPath} (${(archive.length / 1024).toFixed(1)} KB)`,
      );
    } else if (args.format === "xmi") {
      const outPath = args.output
        ? path.resolve(process.cwd(), args.output)
        : path.resolve(path.dirname(filePath), `${baseName}.xmi`);

      console.log(`\x1b[1m[SysML v2]\x1b[0m Exporting ${args.file} to OMG XMI 2.5.1 (.xmi)...`);
      const xmiOpts: Parameters<typeof SysML2XmiInterchange.exportToXmi>[1] = {
        sourceUri: `file://${filePath}`,
      };
      if (args.description) xmiOpts.description = args.description;
      if (args["include-stdlib"] !== undefined) xmiOpts.includeStandardLibrary = args["include-stdlib"];

      const xmiText = await SysML2XmiInterchange.exportToXmi(content, xmiOpts);
      fs.writeFileSync(outPath, xmiText, "utf-8");
      console.log(`\x1b[32m✔ Successfully exported\x1b[0m XMI 2.5.1 document to ${outPath}`);
    } else if (args.format === "ssp") {
      const outPath = args.output
        ? path.resolve(process.cwd(), args.output)
        : path.resolve(path.dirname(filePath), `${baseName}.ssp`);

      console.log(`\x1b[1m[SysML v2]\x1b[0m Packaging multi-physics architecture into SSP container...`);
      const sspResult = await SysML2ContainerExporter.exportToSsp(content, {
        description: args.description || `SysML v2 Model: ${baseName}`,
        version: "1.0",
      });

      fs.writeFileSync(outPath, sspResult.archive);
      console.log(
        `\x1b[32m✔ Successfully packaged\x1b[0m ${sspResult.fmuCount} subsystem FMUs into ${outPath} (${(sspResult.archive.length / 1024).toFixed(1)} KB)`,
      );
    } else if (args.format === "fmu") {
      const outPath = args.output
        ? path.resolve(process.cwd(), args.output)
        : path.resolve(path.dirname(filePath), `${baseName}.fmu`);

      console.log(`\x1b[1m[SysML v2]\x1b[0m Generating monolithic FMI 3.0 FMU with layered terminals...`);
      const fmuResult = await SysML2ContainerExporter.exportToFmi3(content, {
        description: args.description || `SysML v2 Monolithic Model: ${baseName}`,
      });

      fs.writeFileSync(outPath, fmuResult.archive);
      console.log(
        `\x1b[32m✔ Successfully generated\x1b[0m FMI 3.0 FMU at ${outPath} (${(fmuResult.archive.length / 1024).toFixed(1)} KB)`,
      );
    }
  },
};

interface SysMLImportArgs {
  file: string;
  output?: string | undefined;
  indent?: number | undefined;
}

const SysMLImportCommand: CommandModule<{}, SysMLImportArgs> = {
  command: "import <file>",
  describe: "Import OMG SysML v2 Model Interchange (.sysmlx) JSON-LD into textual SysML v2",
  builder: (yargs) => {
    return yargs
      .positional("file", {
        demandOption: true,
        description: "Path to .sysmlx or JSON-LD file",
        type: "string",
      })
      .option("output", {
        alias: "o",
        description: "Target output .sysml file path (default prints to stdout if not specified)",
        type: "string",
      })
      .option("indent", {
        description: "Indentation depth in spaces",
        type: "number",
        default: 2,
      }) as unknown as Argv<SysMLImportArgs>;
  },
  handler: async (args) => {
    const filePath = path.resolve(process.cwd(), args.file);
    if (!fs.existsSync(filePath)) {
      throw new CliError(`Error: file not found: ${filePath}`, {
        exitCode: 1,
        code: "FILE_NOT_FOUND",
      });
    }

    const ext = path.extname(filePath).toLowerCase();
    let sysmlText: string;

    if (ext === ".kpar") {
      console.log(`\x1b[1m[SysML v2]\x1b[0m Importing OMG .kpar archive ${args.file}...`);
      const archiveBytes = fs.readFileSync(filePath);
      const imported = KparArchive.importFromKpar(archiveBytes, { verifyChecksums: true });
      if (!imported.checksumValid) {
        throw new CliError(`Error: .kpar checksum verification failed: ${imported.checksumErrors.join("; ")}`, {
          exitCode: 1,
          code: "INVALID_ARCHIVE",
        });
      }
      sysmlText = Object.entries(imported.files)
        .filter(([name]) => name.endsWith(".sysml") || name.endsWith(".kerml"))
        .map(([name, src]) => `// --- ${name} ---\n${src}`)
        .join("\n\n");
    } else if (ext === ".xmi" || ext === ".xml") {
      console.log(`\x1b[1m[SysML v2]\x1b[0m Importing OMG XMI document ${args.file}...`);
      const content = fs.readFileSync(filePath, "utf-8");
      sysmlText = SysML2XmiInterchange.importFromXmi(content);
    } else {
      const content = fs.readFileSync(filePath, "utf-8");
      try {
        JSON.parse(content);
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        throw new CliError(`Error: Failed to parse '${args.file}' as valid JSON-LD: ${msg}`, {
          exitCode: 1,
          code: "INVALID_JSON",
          cause: err,
        });
      }

      console.log(`\x1b[1m[SysML v2]\x1b[0m Importing OMG Interchange document ${args.file}...`);
      sysmlText = SysML2ModelInterchange.importFromSysmlx(content, {
        indent: args.indent !== undefined ? Math.max(1, Math.floor(args.indent / 2)) : 1,
      });
    }

    if (args.output) {
      const outPath = path.resolve(process.cwd(), args.output);
      fs.writeFileSync(outPath, sysmlText, "utf-8");
      console.log(`\x1b[32m✔ Reconstructed clean SysML v2 text saved to\x1b[0m ${outPath}`);
    } else {
      console.log("\n" + sysmlText);
    }
  },
};

interface SysMLCheckArgs {
  files: string[];
  format: "terminal" | "json";
  strict?: boolean | undefined;
}

export const SysMLCheckCommand: CommandModule<{}, SysMLCheckArgs> = {
  command: ["check <files..>", "lint <files..>", "validate <files..>"],
  describe: "Run frontend static type checking and compiler diagnostics linter on SysML v2 models",
  builder: (yargs) => {
    return yargs
      .positional("files", {
        array: true,
        demandOption: true,
        description: "One or more .sysml files to validate",
        type: "string",
      })
      .option("format", {
        alias: "f",
        description: "Output format",
        choices: ["terminal", "json"],
        default: "terminal",
      })
      .option("strict", {
        description: "Treat warnings as errors",
        type: "boolean",
        default: false,
      }) as unknown as Argv<SysMLCheckArgs>;
  },
  handler: async (args) => {
    const parser = getSysmlParser();
    const ws = createSysML2WorkspaceIndex();
    loadEmbeddedKerMLStdlib(ws, parser ?? undefined);

    const diagnostics: SysMLDiagnostic[] = [];
    const sourceTexts = new Map<string, string>();
    const astMap = new Map<string, SysMLAstNode>();

    const seenDiagKeys = new Set<string>();
    const pushUniqueDiagnostic = (diag: SysMLDiagnostic) => {
      const key = `${diag.file}:${diag.line}:${diag.code}:${diag.message}`;
      if (seenDiagKeys.has(key)) return;
      seenDiagKeys.add(key);
      diagnostics.push(diag);
    };

    const facadeRanUris = new Set<string>();
    for (const f of args.files) {
      const filePath = path.resolve(process.cwd(), f);
      if (!fs.existsSync(filePath)) {
        pushUniqueDiagnostic({
          file: f,
          line: 1,
          col: 1,
          code: "S1001",
          severity: "error",
          message: `File not found: ${filePath}`,
        });
        continue;
      }

      const text = fs.readFileSync(filePath, "utf-8");
      const uri = `file://${filePath}`;
      const relPath = path.relative(process.cwd(), filePath) || f;
      sourceTexts.set(uri, text);

      const tree = parser ? parser.parse(text) : null;
      const ast = tree ? (tree.rootNode as unknown as SysMLAstNode) : null;
      if (ast) {
        astMap.set(uri, ast);
        const facade = (tree as unknown as { facade?: SysMLParserFacade | undefined })?.facade ?? ast?.tree?.facade;
        if (facade && typeof facade.getDiagnostics === "function") {
          const rootPtr = ast.id ?? ast.ptr ?? 0;
          if (rootPtr) {
            if (typeof facade.loadSource === "function") facade.loadSource(text);
            facadeRanUris.add(uri);
            for (const cd of facade.getDiagnostics(rootPtr, 0, 0, text)) {
              const codeNum = typeof cd.code === "number" ? cd.code : 1001;
              const def = getSysML2ErrorCodeDef(codeNum);
              const defMsg = (def?.message as ((arg: string) => string) | undefined)?.("Syntax error");
              const pos = byteToLineCol(text, cd.startOffset ?? 0);
              pushUniqueDiagnostic({
                file: relPath,
                line: pos.line,
                col: pos.col,
                code: `S${codeNum}`,
                rule: def?.rule || "syntax",
                severity: cd.severity === 1 ? "error" : cd.severity === 2 ? "warning" : def?.severity || "error",
                message: cd.message || defMsg || "Syntax error",
              });
            }
          }
        } else if (ast.hasError && (typeof ast.hasError === "function" ? ast.hasError() : Boolean(ast.hasError))) {
          pushUniqueDiagnostic({
            file: relPath,
            line: 1,
            col: 1,
            code: "S1001",
            rule: "parse-error",
            severity: "error",
            message: "Syntax error detected by native WASM GLR parser",
          });
        }
      }
      ws.register(uri, () => ast as unknown as ReturnType<NonNullable<Parameters<typeof ws.register>[1]>>, text);
    }

    const unified = await ws.getIndexAsync();
    const cstProvider = {
      getText: (startOffset: number, endOffset: number, entry?: { resourceId?: string | undefined }) => {
        if (!entry || !entry.resourceId) return null;
        const text = sourceTexts.get(entry.resourceId);
        return text ? text.slice(startOffset, endOffset) : null;
      },
      getNode: (startOffset: number, endOffset: number, entry?: { resourceId?: string | undefined }) => {
        if (!entry || !entry.resourceId) return null;
        const ast = astMap.get(entry.resourceId);
        if (!ast || typeof ast.descendantForIndex !== "function") return null;
        return ast.descendantForIndex(startOffset, Math.max(startOffset, endOffset - 1));
      },
    };
    const qe = createSysML2QueryEngine(
      unified,
      cstProvider as unknown as Parameters<typeof createSysML2QueryEngine>[1],
    );

    // Run semantic & formal verification linter queries
    for (const [uri, text] of sourceTexts.entries()) {
      const relPath = path.relative(process.cwd(), uri.replace(/^file:\/\//, "")) || uri.replace(/^file:\/\//, "");
      const entryLints = qe.runAllLints(uri);
      const skipNaming = facadeRanUris.has(uri);
      for (const l of entryLints) {
        if (!l) continue;
        if (skipNaming && (l.lintName === "definitionNaming" || l.lintName === "usageNaming")) continue;
        const pos = byteToLineCol(text, l.startOffset ?? 0);
        pushUniqueDiagnostic({
          file: relPath,
          line: pos.line,
          col: pos.col,
          code: l.code ? `S${l.code}` : "S4000",
          rule: l.lintName || "semantic",
          severity: l.severity || "warning",
          message: l.message,
        });
      }
    }

    if (args.format === "json") {
      console.log(JSON.stringify(diagnostics, null, 2));
    } else {
      console.log(`\n\x1b[1mSysML v2 Static Diagnostic Report:\x1b[0m`);
      if (diagnostics.length === 0) {
        console.log(
          `\x1b[32m✔ All ${args.files.length} file(s) passed static checks with 0 errors and 0 warnings.\x1b[0m\n`,
        );
        return;
      }

      for (const d of diagnostics) {
        const color = d.severity === "error" ? "\x1b[31m" : d.severity === "warning" ? "\x1b[33m" : "\x1b[36m";
        const badge = `${color}[${d.code}]\x1b[0m`;
        console.log(`  ${d.file}:${d.line}:${d.col} - ${badge} ${d.message}`);
      }

      const errors = diagnostics.filter((d) => d.severity === "error").length;
      const warnings = diagnostics.filter((d) => d.severity === "warning").length;
      console.log(`\nFound ${errors} error(s) and ${warnings} warning(s).\n`);

      if (errors > 0 || (args.strict && warnings > 0)) {
        process.exitCode = 1;
      }
    }
  },
};

interface SysMLInfoArgs {
  file: string;
  format: "table" | "json";
}

export const SysMLInfoCommand: CommandModule<{}, SysMLInfoArgs> = {
  command: "info <file>",
  aliases: ["inspect <file>", "summary <file>", "inspect", "summary"],
  describe: "Inspect model architecture, symbol counts, and structural metrics of a SysML v2 file",
  builder: (yargs) => {
    return yargs
      .positional("file", {
        demandOption: true,
        description: "Path to .sysml or .sysmlx file",
        type: "string",
      })
      .option("format", {
        alias: "f",
        description: "Output display format",
        choices: ["table", "json"],
        default: "table",
      }) as unknown as Argv<SysMLInfoArgs>;
  },
  handler: async (args) => {
    const filePath = path.resolve(process.cwd(), args.file);
    if (!fs.existsSync(filePath)) {
      throw new CliError(`Error: file not found: ${filePath}`, {
        exitCode: 1,
        code: "FILE_NOT_FOUND",
      });
    }

    const content = fs.readFileSync(filePath, "utf-8");
    const parser = getSysmlParser();
    const ws = createSysML2WorkspaceIndex();
    const uri = `file://${filePath}`;

    ws.register(uri, () => {
      const tree = parser ? parser.parse(content) : null;
      return tree ? (tree.rootNode as unknown as ReturnType<NonNullable<Parameters<typeof ws.register>[1]>>) : null;
    });

    const unified = await ws.getIndexAsync();
    const qe = createSysML2QueryEngine(unified);
    const db = qe.toQueryDB();

    const entries = db.allEntries().filter((e) => e.resourceId === uri);
    const packages = entries.filter((e) => e.ruleName === "Package");
    const partDefs = entries.filter((e) => e.ruleName === "PartDefinition");
    const portDefs = entries.filter((e) => e.ruleName === "PortDefinition");
    const partUsages = entries.filter((e) => e.ruleName === "PartUsage");
    const portUsages = entries.filter((e) => e.ruleName === "PortUsage");
    const reqDefs = entries.filter((e) => e.ruleName === "RequirementDefinition");
    const reqUsages = entries.filter((e) => e.ruleName === "RequirementUsage");
    const connections = entries.filter(
      (e) => e.ruleName === "ConnectionUsage" || e.ruleName === "BindingConnectorAsUsage",
    );
    const constraints = entries.filter(
      (e) => e.ruleName === "ConstraintUsage" || e.ruleName === "AssertConstraintUsage",
    );

    const infoData = {
      file: args.file,
      totalSymbols: entries.length,
      packages: packages.map((p) => p.name || "<anonymous>"),
      definitions: {
        parts: partDefs.length,
        ports: portDefs.length,
        requirements: reqDefs.length,
      },
      usages: {
        parts: partUsages.length,
        ports: portUsages.length,
        requirements: reqUsages.length,
        connections: connections.length,
        constraints: constraints.length,
      },
    };

    if (args.format === "json") {
      console.log(JSON.stringify(infoData, null, 2));
    } else {
      console.log(`\n\x1b[1mSysML v2 Model Inspection:\x1b[0m ${args.file}`);
      console.log(`--------------------------------------------------`);
      console.log(`Packages:      ${packages.map((p) => p.name).join(", ") || "None"}`);
      console.log(`Total Symbols: ${entries.length}`);
      console.log(`\x1b[1mDefinitions:\x1b[0m`);
      console.log(`  Part Definitions:        ${partDefs.length}`);
      console.log(`  Port Definitions:        ${portDefs.length}`);
      console.log(`  Requirement Definitions: ${reqDefs.length}`);
      console.log(`\x1b[1mUsages & Architecture:\x1b[0m`);
      console.log(`  Part Usages:             ${partUsages.length}`);
      console.log(`  Port Usages:             ${portUsages.length}`);
      console.log(`  Connections:             ${connections.length}`);
      console.log(`  Constraints:             ${constraints.length}`);
      console.log(`  Requirement Usages:      ${reqUsages.length}\n`);
    }
  },
};

interface SysMLSyncPullArgs {
  target: "twc" | "mms" | "omg-api";
  url: string;
  resource?: string | undefined;
  org?: string | undefined;
  branch?: string | undefined;
  token?: string | undefined;
  output?: string | undefined;
}

const SysMLSyncPullCommand: CommandModule<{}, SysMLSyncPullArgs> = {
  command: "pull",
  describe:
    "Pull model elements from Cameo Teamwork Cloud (TWC), OpenMBEE MMS, or OMG Systems Modeling API v2 and generate .sysml",
  builder: (yargs) => {
    return yargs
      .option("target", {
        alias: "t",
        demandOption: true,
        choices: ["twc", "mms", "omg-api"],
        description: "Target enterprise repository system",
      })
      .option("url", {
        demandOption: true,
        type: "string",
        description: "Base URL of TWC or MMS instance",
      })
      .option("resource", {
        alias: "r",
        type: "string",
        description: "TWC Resource ID or MMS Project ID",
      })
      .option("org", {
        type: "string",
        description: "OpenMBEE MMS Organization ID",
      })
      .option("branch", {
        alias: "b",
        type: "string",
        default: "master",
        description: "Branch or ref name",
      })
      .option("token", {
        type: "string",
        description: "Bearer authentication token",
      })
      .option("output", {
        alias: "o",
        type: "string",
        description: "Target output .sysml file path",
      }) as unknown as Argv<SysMLSyncPullArgs>;
  },
  handler: async (args) => {
    console.log(`\x1b[1m[SysML v2 Sync]\x1b[0m Pulling from ${args.target.toUpperCase()} at ${args.url}...`);
    let result;
    if (args.target === "twc") {
      if (!args.resource) {
        throw new CliError("Error: --resource <resourceId> is required for Teamwork Cloud", {
          exitCode: 1,
          code: "INVALID_ARGUMENTS",
        });
      }
      result = await SysML2EnterpriseSyncGateway.pullFromTwc({
        baseUrl: args.url,
        resourceId: args.resource,
        branch: args.branch,
        authToken: args.token,
      });
    } else if (args.target === "omg-api") {
      if (!args.resource) {
        throw new CliError("Error: --resource <projectId> is required for OMG Systems Modeling API v2", {
          exitCode: 1,
          code: "INVALID_ARGUMENTS",
        });
      }
      result = await SysML2EnterpriseSyncGateway.pullFromOmgApi({
        baseUrl: args.url,
        projectId: args.resource,
        branchId: args.branch,
        authToken: args.token,
      });
    } else {
      if (!args.org || !args.resource) {
        throw new CliError("Error: --org <orgId> and --resource <projectId> are required for OpenMBEE MMS", {
          exitCode: 1,
          code: "INVALID_ARGUMENTS",
        });
      }
      result = await SysML2EnterpriseSyncGateway.pullFromMms({
        baseUrl: args.url,
        orgId: args.org,
        projectId: args.resource,
        refId: args.branch,
        authToken: args.token,
      });
    }

    if (args.output) {
      const outPath = path.resolve(process.cwd(), args.output);
      fs.writeFileSync(outPath, result.sysmlSource, "utf-8");
      console.log(
        `\x1b[32m✔ Successfully pulled\x1b[0m ${result.elementCount} elements at revision '${result.remoteRevision}' to ${outPath}`,
      );
    } else {
      console.log(`\n// Revision: ${result.remoteRevision} (${result.elementCount} elements)\n`);
      console.log(result.sysmlSource);
    }
  },
};

interface SysMLSyncPushArgs {
  file: string;
  target: "twc" | "mms" | "omg-api";
  url: string;
  resource?: string | undefined;
  org?: string | undefined;
  branch?: string | undefined;
  token?: string | undefined;
  message: string;
  force?: boolean | undefined;
}

const SysMLSyncPushCommand: CommandModule<{}, SysMLSyncPushArgs> = {
  command: "push <file>",
  describe: "Push local SysML v2 source changes upstream to TWC, OpenMBEE MMS, or OMG Systems Modeling API v2",
  builder: (yargs) => {
    return yargs
      .positional("file", {
        demandOption: true,
        type: "string",
        description: "Path to .sysml file to push",
      })
      .option("target", {
        alias: "t",
        demandOption: true,
        choices: ["twc", "mms", "omg-api"],
        description: "Target enterprise repository system",
      })
      .option("url", {
        demandOption: true,
        type: "string",
        description: "Base URL of TWC or MMS instance",
      })
      .option("resource", {
        alias: "r",
        type: "string",
        description: "TWC Resource ID or MMS Project ID",
      })
      .option("org", {
        type: "string",
        description: "OpenMBEE MMS Organization ID",
      })
      .option("branch", {
        alias: "b",
        type: "string",
        default: "master",
        description: "Branch or ref name",
      })
      .option("token", {
        type: "string",
        description: "Bearer authentication token",
      })
      .option("message", {
        alias: "m",
        demandOption: true,
        type: "string",
        description: "Commit message describing the revision",
      })
      .option("force", {
        type: "boolean",
        default: false,
        description: "Force push and overwrite conflicting upstream revisions",
      }) as unknown as Argv<SysMLSyncPushArgs>;
  },
  handler: async (args) => {
    const filePath = path.resolve(process.cwd(), args.file);
    if (!fs.existsSync(filePath)) {
      throw new CliError(`Error: file not found: ${filePath}`, {
        exitCode: 1,
        code: "FILE_NOT_FOUND",
      });
    }
    const content = fs.readFileSync(filePath, "utf-8");

    console.log(`\x1b[1m[SysML v2 Sync]\x1b[0m Pushing ${args.file} to ${args.target.toUpperCase()}...`);
    let result;
    try {
      if (args.target === "twc") {
        if (!args.resource) {
          throw new CliError("Error: --resource <resourceId> is required for Teamwork Cloud", {
            exitCode: 1,
            code: "INVALID_ARGUMENTS",
          });
        }
        result = await SysML2EnterpriseSyncGateway.pushToTwc(
          {
            baseUrl: args.url,
            resourceId: args.resource,
            branch: args.branch,
            authToken: args.token,
          },
          content,
          {
            commitMessage: args.message,
            force: args.force,
          },
        );
      } else if (args.target === "omg-api") {
        if (!args.resource) {
          throw new CliError("Error: --resource <projectId> is required for OMG Systems Modeling API v2", {
            exitCode: 1,
            code: "INVALID_ARGUMENTS",
          });
        }
        result = await SysML2EnterpriseSyncGateway.pushToOmgApi(
          {
            baseUrl: args.url,
            projectId: args.resource,
            branchId: args.branch,
            authToken: args.token,
          },
          content,
          {
            commitMessage: args.message,
            force: args.force,
          },
        );
      } else {
        if (!args.org || !args.resource) {
          throw new CliError("Error: --org <orgId> and --resource <projectId> are required for OpenMBEE MMS", {
            exitCode: 1,
            code: "INVALID_ARGUMENTS",
          });
        }
        result = await SysML2EnterpriseSyncGateway.pushToMms(
          {
            baseUrl: args.url,
            orgId: args.org,
            projectId: args.resource,
            refId: args.branch,
            authToken: args.token,
          },
          content,
          {
            commitMessage: args.message,
            force: args.force,
          },
        );
      }

      console.log(
        `\x1b[32m✔ Successfully committed revision\x1b[0m '${result.newRevision}' (${result.elementsCommitted} elements: +${result.diffSummary.added} ~${result.diffSummary.modified} -${result.diffSummary.deleted})`,
      );
    } catch (err: unknown) {
      if (err instanceof CliError) throw err;
      const msg = err instanceof Error ? err.message : String(err);
      throw new CliError(`Commit Error: ${msg}`, {
        exitCode: 1,
        code: "SYNC_PUSH_FAILED",
        cause: err,
      });
    }
  },
};

async function buildWorkspaceForSysmlFiles(files: readonly string[]) {
  const parser = getSysmlParser();
  const ws = createSysML2WorkspaceIndex();
  loadEmbeddedKerMLStdlib(ws, parser ?? undefined);

  const sourceTexts = new Map<string, string>();
  const astMap = new Map<string, SysMLAstNode>();
  const missingFiles: string[] = [];

  for (const f of files) {
    const filePath = path.resolve(process.cwd(), f);
    if (!fs.existsSync(filePath)) {
      missingFiles.push(filePath);
      continue;
    }
    const text = fs.readFileSync(filePath, "utf-8");
    const uri = `file://${filePath}`;
    sourceTexts.set(uri, text);
    const tree = parser ? parser.parse(text) : null;
    const ast = tree ? (tree.rootNode as unknown as SysMLAstNode) : null;
    if (ast) astMap.set(uri, ast);
    ws.register(uri, () => ast as unknown as ReturnType<NonNullable<Parameters<typeof ws.register>[1]>>, text);
  }

  const unified = await ws.getIndexAsync();
  const cstProvider = {
    getText: (startOffset: number, endOffset: number, entry?: { resourceId?: string | undefined }) => {
      if (!entry || !entry.resourceId) return null;
      const text = sourceTexts.get(entry.resourceId);
      return text ? text.slice(startOffset, endOffset) : null;
    },
    getNode: (startOffset: number, endOffset: number, entry?: { resourceId?: string | undefined }) => {
      if (!entry || !entry.resourceId) return null;
      const ast = astMap.get(entry.resourceId);
      if (!ast || typeof ast.descendantForIndex !== "function") return null;
      return ast.descendantForIndex(startOffset, Math.max(startOffset, endOffset - 1));
    },
  };
  const qe = createSysML2QueryEngine(unified, cstProvider as unknown as Parameters<typeof createSysML2QueryEngine>[1]);
  return { qe, qdb: qe.toQueryDB(), unified, sourceTexts, missingFiles };
}

interface SysMLEvalArgs {
  files: string[];
  target?: string[] | undefined;
  all?: boolean | undefined;
  "number-format": "exact" | "decimal" | "approx" | "mixed" | "parens" | "overline" | "unicode";
  format: "terminal" | "json";
}

const NUMBER_FORMAT_CHOICES = ["exact", "decimal", "approx", "mixed", "parens", "overline", "unicode"] as const;

const SysMLEvalCommand: CommandModule<{}, SysMLEvalArgs> = {
  command: "eval <files..>",
  describe: "Evaluate bound SysML v2 / KerML feature values with exact rational arithmetic and SI unit conversions",
  builder: (yargs) => {
    return yargs
      .positional("files", {
        array: true,
        demandOption: true,
        description: "One or more .sysml / .kerml files",
        type: "string",
      })
      .option("target", {
        alias: "t",
        array: true,
        description: "Qualified feature name(s) to evaluate (e.g. Demo::carTotal)",
        type: "string",
      })
      .option("all", {
        description: "Evaluate all bound features in the model",
        type: "boolean",
        default: true,
      })
      .option("number-format", {
        description: "Number display style",
        choices: NUMBER_FORMAT_CHOICES,
        default: "exact" as const,
      })
      .option("format", {
        alias: "f",
        description: "Output format",
        choices: ["terminal", "json"] as const,
        default: "terminal" as const,
      }) as unknown as Argv<SysMLEvalArgs>;
  },
  handler: async (args) => {
    const { qdb, missingFiles } = await buildWorkspaceForSysmlFiles(args.files);
    if (missingFiles.length > 0) {
      throw new CliError(`Error: file not found: ${missingFiles[0]}`, {
        exitCode: 1,
        code: "FILE_NOT_FOUND",
      });
    }
    const evaluator = new SysML2ModelEvaluator(qdb);
    const fmtOpts = { style: args["number-format"] };

    const items: Array<{ name: string; value: string; kind: string }> = [];
    if (args.target && args.target.length > 0) {
      for (const fqn of args.target) {
        const sym = evaluator.resolveQualified(fqn);
        if (!sym) {
          items.push({ name: fqn, value: `<unresolved: ${fqn}>`, kind: "undecided" });
          continue;
        }
        const stack =
          sym.parentId !== null
            ? [qdb.symbol(sym.parentId)!].filter(
                (p) => p && p.ruleName !== "Package" && p.ruleName !== "LibraryPackage",
              )
            : [];
        const val = evaluator.evaluateFeature(sym, evaluator.createContext(stack));
        items.push({ name: fqn, value: formatSysML2Value(val, fmtOpts), kind: val.kind });
      }
    } else {
      for (const entry of evaluator.evaluateAllFeatures()) {
        items.push({
          name: entry.fqn,
          value: formatSysML2Value(entry.value, fmtOpts),
          kind: entry.value.kind,
        });
      }
    }

    if (args.format === "json") {
      console.log(JSON.stringify({ results: items }, null, 2));
    } else {
      for (const item of items) {
        console.log(`${item.name} = ${item.value}`);
      }
    }
  },
};

interface SysMLVerifyArgs {
  files: string[];
  ranges?: boolean | undefined;
  solve?: boolean | undefined;
  z3?: string | undefined;
  timeout?: number | undefined;
  "value-units": "si" | "as-written";
  "number-format": "exact" | "decimal" | "approx" | "mixed" | "parens" | "overline" | "unicode";
  format: "terminal" | "json";
  certificate?: string | undefined;
  "stl-trace"?: string | undefined;
  "unsat-core"?: boolean | undefined;
  optimize?: string | undefined;
  direction: "min" | "max";
}

const SysMLVerifyCommand: CommandModule<{}, SysMLVerifyArgs> = {
  command: "verify <files..>",
  describe: "Verify SysML v2 constraints & satisfy claims (3-valued evaluation, --ranges propagation, --solve SMT/Z3)",
  builder: (yargs) => {
    return yargs
      .positional("files", {
        array: true,
        demandOption: true,
        description: "One or more .sysml / .kerml files",
        type: "string",
      })
      .option("ranges", {
        description: "Run exact-rational bidirectional interval propagation",
        type: "boolean",
        default: false,
      })
      .option("solve", {
        description: "Run interval propagation and dispatch residual undecided constraints to SMT",
        type: "boolean",
        default: false,
      })
      .option("z3", {
        description: "Use external Z3 subprocess (optional path to z3 binary; implies --solve)",
        type: "string",
      })
      .option("timeout", {
        description: "Per-query solver timeout in milliseconds",
        type: "number",
        default: 4000,
      })
      .option("value-units", {
        description: "Display unit mode for witnesses and narrowed ranges",
        choices: ["si", "as-written"] as const,
        default: "si" as const,
      })
      .option("number-format", {
        description: "Number display style",
        choices: NUMBER_FORMAT_CHOICES,
        default: "exact" as const,
      })
      .option("format", {
        alias: "f",
        description: "Output format",
        choices: ["terminal", "json"] as const,
        default: "terminal" as const,
      })
      .option("certificate", {
        description: "Write tamper-evident SHA-256 DigitalThreadProofManifest certificate JSON to file",
        type: "string",
      })
      .option("stl-trace", {
        description: "Evaluate SysML v2 requirements as STL robustness over a JSON trace file { times, signals }",
        type: "string",
      })
      .option("unsat-core", {
        description: "Extract minimal conflicting subset of constraints when jointly unsatisfiable",
        type: "boolean",
        default: false,
      })
      .option("optimize", {
        description: "Optimize an objective expression modulo model constraints (OMT)",
        type: "string",
      })
      .option("direction", {
        description: "Optimization direction for --optimize",
        choices: ["min", "max"] as const,
        default: "min" as const,
      }) as unknown as Argv<SysMLVerifyArgs>;
  },
  handler: async (args) => {
    const { qdb, sourceTexts, missingFiles } = await buildWorkspaceForSysmlFiles(args.files);
    if (missingFiles.length > 0) {
      throw new CliError(`Error: file not found: ${missingFiles[0]}`, {
        exitCode: 1,
        code: "FILE_NOT_FOUND",
      });
    }

    const useZ3 = args.z3 !== undefined;
    const z3Path = typeof args.z3 === "string" && args.z3.trim().length > 0 ? args.z3.trim() : undefined;
    const solveEnabled = Boolean(args.solve || useZ3 || args["unsat-core"] || args.optimize);
    const report = await verifyModelConstraints(qdb, {
      ranges: Boolean(args.ranges || solveEnabled),
      solve: solveEnabled,
      unsatCore: Boolean(args["unsat-core"]),
      backend: useZ3 ? "z3" : "in-process",
      ...(z3Path ? { z3Path } : {}),
      timeoutMs: args.timeout ?? 4000,
      valueUnits: args["value-units"],
    });

    const optReport = args.optimize
      ? optimizeSysmlObjective(qdb, {
          objectiveExpr: args.optimize,
          direction: args.direction === "max" ? "maximize" : "minimize",
          narrowedRanges: report.narrowedRanges,
        })
      : undefined;

    let stlReport: SysmlStlEvaluationReport | undefined;
    if (args["stl-trace"]) {
      const tracePath = path.resolve(process.cwd(), args["stl-trace"]);
      if (!fs.existsSync(tracePath)) {
        throw new CliError(`Error: STL trace file not found: ${tracePath}`, {
          exitCode: 1,
          code: "FILE_NOT_FOUND",
        });
      }
      let traceData: unknown;
      try {
        traceData = JSON.parse(fs.readFileSync(tracePath, "utf-8"));
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        throw new CliError(`Error: invalid JSON in STL trace file '${tracePath}': ${msg}`, {
          exitCode: 1,
          code: "INVALID_JSON",
          cause: err,
        });
      }
      if (
        !traceData ||
        typeof traceData !== "object" ||
        (!Array.isArray((traceData as { times?: unknown }).times) &&
          !Array.isArray((traceData as { time?: unknown }).time)) ||
        typeof (traceData as { signals?: unknown }).signals !== "object" ||
        (traceData as { signals?: unknown }).signals === null ||
        Array.isArray((traceData as { signals?: unknown }).signals)
      ) {
        throw new CliError(
          `Error: STL trace file '${tracePath}' must contain { times: number[], signals: Record<string, number[]> }`,
          { exitCode: 1, code: "INVALID_STL_TRACE" },
        );
      }
      try {
        stlReport = evaluateSysmlRequirementsAsStl(qdb, traceData as SysmlStlTrajectoryInput);
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        throw new CliError(`STL Evaluation Error: ${msg}`, {
          exitCode: 1,
          code: "STL_EVALUATION_ERROR",
          cause: err,
        });
      }
    }

    let certificateDigest: string | undefined;
    let certificateOutPath: string | undefined;
    if (args.certificate) {
      const artifacts = Array.from(sourceTexts.entries()).map(([pathOrUri, content]) => ({
        domain: "sysml2",
        pathOrUri,
        content,
      }));
      const cert = await generatePolyglotVerificationCertificate(qdb, {
        artifacts,
        verificationReport: report,
      });
      certificateOutPath = path.resolve(process.cwd(), args.certificate);
      fs.mkdirSync(path.dirname(certificateOutPath), { recursive: true });
      fs.writeFileSync(certificateOutPath, `${JSON.stringify(cert.manifest, null, 2)}\n`, "utf-8");
      certificateDigest = cert.digest;
    }

    const fmtOpts = { style: args["number-format"] };
    const locFor = (sym: { resourceId?: string | undefined; startOffset: number }) => {
      const uri = sym.resourceId ?? "";
      const text = sourceTexts.get(uri);
      const file = uri.startsWith("file://")
        ? path.relative(process.cwd(), uri.slice(7))
        : (args.files[0] ?? "<model>");
      if (!text) return `${file}:1:1`;
      const pos = byteToLineCol(text, sym.startOffset);
      return `${file}:${pos.line}:${pos.col}`;
    };

    if (args.format === "json") {
      const serialized = {
        satisfiedCount: report.satisfiedCount,
        violatedCount: report.violatedCount,
        undecidedCount: report.undecidedCount,
        constraints: report.constraints.map((c) => ({
          ...c,
          bindings: Object.fromEntries(Object.entries(c.bindings).map(([k, v]) => [k, formatSysML2Value(v, fmtOpts)])),
          ...(c.solve && c.solve.status === "satisfiable"
            ? {
                solve: {
                  status: "satisfiable",
                  witness: Object.fromEntries(
                    Object.entries(c.solve.witness).map(([k, v]) => [k, formatSysML2Value(v, fmtOpts)]),
                  ),
                },
              }
            : {}),
        })),
        claims: report.claims.map((cl) => ({
          requirementName: cl.requirementName,
          subjectName: cl.subjectName,
          negated: cl.negated,
          verdict: cl.verdict,
          vacuous: cl.vacuous,
          traces: cl.traces.map((t) => ({
            expression: t.expression,
            verdict: t.verdict,
            bindings: Object.fromEntries(
              Object.entries(t.bindings).map(([k, v]) => [k, formatSysML2Value(v, fmtOpts)]),
            ),
            ...(t.reason ? { reason: t.reason } : {}),
          })),
        })),
        narrowedRanges: Object.fromEntries(
          Array.from(report.narrowedRanges.entries()).map(([k, d]) => [
            k,
            formatPropagatedDomain(d, args["number-format"]),
          ]),
        ),
        ...(report.unsatCore ? { unsatCore: report.unsatCore } : {}),
        ...(optReport
          ? {
              optimization: {
                status: optReport.status,
                objective: args.optimize,
                direction: args.direction === "max" ? "maximize" : "minimize",
                ...(optReport.objectiveValue
                  ? { objectiveValue: formatSysML2Value(optReport.objectiveValue, fmtOpts) }
                  : {}),
                ...(optReport.witness
                  ? {
                      witness: Object.fromEntries(
                        Object.entries(optReport.witness).map(([k, v]) => [k, formatSysML2Value(v, fmtOpts)]),
                      ),
                    }
                  : {}),
                iterations: optReport.iterations,
                ...(optReport.reason ? { reason: optReport.reason } : {}),
              },
            }
          : {}),
        ...(certificateDigest !== undefined ? { certificateDigest } : {}),
        ...(stlReport !== undefined
          ? {
              stl: {
                ...stlReport,
                results: stlReport.results.map((r) => ({
                  ...r,
                  robustnessTrajectory: Array.from(r.robustnessTrajectory),
                })),
              },
            }
          : {}),
      };
      console.log(JSON.stringify(serialized, null, 2));
    } else {
      for (const c of report.constraints) {
        const sym = qdb.symbol(Number(c.id.replace(/^c_/, "")));
        const loc = sym ? locFor(sym) : "<model>";
        const vLabel = c.verdict === "violated" ? "VIOLATED" : c.verdict;
        let suffix = c.reason ? ` (${c.reason})` : "";
        if (c.solve) {
          if (c.solve.status === "valid") suffix += " — solver: valid";
          else if (c.solve.status === "unsatisfiable") suffix += " — solver: unsatisfiable";
          else if (c.solve.status === "satisfiable") {
            const wStr = Object.entries(c.solve.witness)
              .map(([k, v]) => `${k} = ${formatSysML2Value(v, fmtOpts)}`)
              .join(", ");
            suffix += ` — solver: satisfiable${wStr ? `, e.g. ${wStr}` : ""}`;
          } else {
            suffix += ` — solver: unknown (${c.solve.reason})`;
          }
        }
        console.log(`${loc}  ${c.name} (${c.elementType}): ${vLabel}${suffix}`);
      }

      for (const cl of report.claims) {
        const loc = locFor(cl.claimSymbol);
        const vLabel = cl.verdict === "violated" ? "VIOLATED" : cl.verdict;
        console.log(`${loc}  satisfies ${cl.requirementName} by ${cl.subjectName}: ${vLabel}`);
        if (cl.verdict !== "satisfied") {
          for (const tr of cl.traces) {
            if (tr.verdict === "satisfied") continue;
            const bStr = Object.entries(tr.bindings)
              .map(([k, v]) => `${k} = ${formatSysML2Value(v, fmtOpts)}`)
              .join(", ");
            console.log(
              `  ${locFor(tr.symbol)}  ${tr.expression}: ${tr.verdict.toUpperCase()}${bStr ? ` (with ${bStr})` : ""}`,
            );
          }
        }
      }

      console.log(
        `${report.satisfiedCount} satisfied, ${report.violatedCount} violated, ${report.undecidedCount} undecided`,
      );

      if (args.ranges && report.narrowedRanges.size > 0) {
        console.log("\nnarrowed ranges:");
        for (const [k, d] of report.narrowedRanges) {
          console.log(`  ${k} ∈ ${formatPropagatedDomain(d, args["number-format"])}`);
        }
      }

      if (stlReport) {
        console.log("\nSTL requirement evaluation:");
        for (const r of stlReport.results) {
          const crit = r.criticalTime !== undefined ? `, criticalTime=${r.criticalTime}` : "";
          console.log(`  ${r.name}: rho0=${r.rho0}, satisfied=${r.satisfied}${crit}`);
        }
        for (const s of stlReport.skippedRequirements) {
          console.log(`  ${s.name}: skipped (${s.reason})`);
        }
        console.log(
          `STL summary: ${stlReport.satisfiedCount} satisfied, ${stlReport.violatedCount} violated, rho0=${stlReport.rho0}${stlReport.criticalTime !== undefined ? `, criticalTime=${stlReport.criticalTime}` : ""}`,
        );
      }

      if (certificateDigest !== undefined && certificateOutPath !== undefined) {
        console.log(`\nCertificate SHA-256: ${certificateDigest} (${certificateOutPath})`);
      }

      if (report.unsatCore?.isUnsat) {
        console.log(
          `\nMinimal UNSAT core (${report.unsatCore.coreIds.length}): ${report.unsatCore.coreNames.join(", ")}`,
        );
      }

      if (optReport) {
        const valStr = optReport.objectiveValue
          ? formatSysML2Value(optReport.objectiveValue, fmtOpts)
          : optReport.status;
        const wStr = optReport.witness
          ? Object.entries(optReport.witness)
              .map(([k, v]) => `${k} = ${formatSysML2Value(v, fmtOpts)}`)
              .join(", ")
          : "";
        console.log(
          `\nOptimization (${args.direction === "max" ? "maximize" : "minimize"} ${args.optimize}): ${valStr}${wStr ? ` with ${wStr}` : ""} [${optReport.status}]`,
        );
      }
    }

    if (report.violatedCount > 0 || (stlReport && stlReport.violatedCount > 0)) {
      process.exitCode = 1;
    }
  },
};

interface SysMLQueryArgs {
  expr: string;
  files: string[];
  "number-format": "exact" | "decimal" | "approx" | "mixed" | "parens" | "overline" | "unicode";
  format: "terminal" | "json";
}

const SysMLQueryCommand: CommandModule<{}, SysMLQueryArgs> = {
  command: "query <expr> <files..>",
  describe:
    "Evaluate a KerML/SysML v2 model query expression (e.g. 'ownedFeature(Demo::Vehicle)->select { in p; p istype Demo::Wheel }')",
  builder: (yargs) => {
    return yargs
      .positional("expr", {
        demandOption: true,
        description: "KerML/SysML v2 query expression",
        type: "string",
      })
      .positional("files", {
        array: true,
        demandOption: true,
        description: "One or more .sysml / .kerml files",
        type: "string",
      })
      .option("number-format", {
        description: "Number display style",
        choices: NUMBER_FORMAT_CHOICES,
        default: "exact" as const,
      })
      .option("format", {
        alias: "f",
        description: "Output format",
        choices: ["terminal", "json"] as const,
        default: "terminal" as const,
      }) as unknown as Argv<SysMLQueryArgs>;
  },
  handler: async (args) => {
    const { qdb, missingFiles } = await buildWorkspaceForSysmlFiles(args.files);
    if (missingFiles.length > 0) {
      throw new CliError(`Error: file not found: ${missingFiles[0]}`, {
        exitCode: 1,
        code: "FILE_NOT_FOUND",
      });
    }
    const evaluator = new SysML2ModelEvaluator(qdb);
    const report = evaluator.evaluateExpressionReport(args.expr);
    const fmtOpts = { style: args["number-format"] };
    const formatted = formatSysML2Value(report.value, fmtOpts);
    if (args.format === "json") {
      console.log(
        JSON.stringify(
          {
            expression: args.expr,
            kind: report.value.kind,
            value: formatted,
            dependencies: report.dependencies,
            hiddenDefaultFailures: report.hiddenDefaultFailures,
          },
          null,
          2,
        ),
      );
    } else {
      console.log(formatted);
    }
  },
};

interface SysMLRenderArgs {
  file: string;
  view: string;
  format: SysML2TextDiagramFormat | "json";
  output?: string | undefined;
}

const SysMLRenderCommand: CommandModule<{}, SysMLRenderArgs> = {
  command: "render <file>",
  describe: "Render a SysML v2 view to Mermaid, Graphviz DOT, PlantUML, D2, or diagram JSON",
  builder: (yargs) => {
    return yargs
      .positional("file", {
        demandOption: true,
        description: "Path to .sysml or .kerml source file",
        type: "string",
      })
      .option("view", {
        alias: "V",
        description:
          "SysML v2 diagram view (BDD, IBD, StateMachine, Activity, UseCase, Requirement, Parametric, Package, All)",
        default: "BDD",
        type: "string",
      })
      .option("format", {
        alias: "f",
        description: "Output diagram format",
        choices: ["mermaid", "dot", "plantuml", "d2", "json"] as const,
        default: "mermaid" as const,
      })
      .option("output", {
        alias: "o",
        description: "Optional output file path (prints to stdout when omitted)",
        type: "string",
      }) as unknown as Argv<SysMLRenderArgs>;
  },
  handler: async (args) => {
    const { unified, sourceTexts, missingFiles } = await buildWorkspaceForSysmlFiles([args.file]);
    if (missingFiles.length > 0) {
      throw new CliError(`Error: file not found: ${missingFiles[0]}`, {
        exitCode: 1,
        code: "FILE_NOT_FOUND",
      });
    }
    const docUri = Array.from(sourceTexts.keys())[0] ?? `file://${path.resolve(process.cwd(), args.file)}`;
    const diagram = buildSysML2DiagramData(
      unified as unknown as Parameters<typeof buildSysML2DiagramData>[0],
      docUri,
      undefined,
      args.view,
    );
    const rendered =
      args.format === "json"
        ? JSON.stringify(diagram, null, 2)
        : renderSysML2DiagramText(diagram, args.format, args.view);

    if (args.output) {
      const outAbs = path.resolve(process.cwd(), args.output);
      fs.mkdirSync(path.dirname(outAbs), { recursive: true });
      fs.writeFileSync(outAbs, `${rendered}\n`, "utf8");
      console.log(`Rendered ${args.view} (${args.format}) -> ${outAbs}`);
    } else {
      console.log(rendered);
    }
  },
};

const SysMLSyncCommand: CommandModule = {
  command: "sync <action>",
  describe:
    "Synchronize SysML v2 models with Cameo Teamwork Cloud (TWC)-compatible servers or OpenMBEE MMS enterprise servers",
  builder: (yargs) => {
    return yargs
      .command(SysMLSyncPullCommand)
      .command(SysMLSyncPushCommand)
      .demandCommand(1, "Please specify a sync action (pull or push)");
  },
  handler: () => {},
};

export const SysML: CommandModule = {
  command: "sysml <action>",
  describe: "OMG SysML v2 engineering toolkit: standard interchange (.sysmlx), validation, and container export",
  builder: (yargs) => {
    return yargs
      .command(SysMLExportCommand)
      .command(SysMLImportCommand)
      .command(SysMLCheckCommand)
      .command(SysMLEvalCommand)
      .command(SysMLVerifyCommand)
      .command(SysMLQueryCommand)
      .command(SysMLInfoCommand)
      .command(SysMLRenderCommand)
      .command(SysMLSyncCommand)
      .demandCommand(1, "Please specify an action (export, import, check, eval, verify, query, info, render, or sync)");
  },
  handler: () => {},
};
