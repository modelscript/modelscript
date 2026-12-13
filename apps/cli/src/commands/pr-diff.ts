// SPDX-License-Identifier: AGPL-3.0-or-later
//
// ModelScript PR-Diff CLI Command:
// Computes an AST-aware visual and semantic pull request diff across Git revisions
// for SysML v2, Modelica, and polyglot architecture models.

import { renderVisualDiffToHtml } from "@modelscript/diagram/html-diff-bundle";
import { buildVisualDiffGraph } from "@modelscript/diagram/visual-diff";
import { renderVisualDiffToSvg } from "@modelscript/diagram/visual-diff-renderer";
import { createModelicaWorkspaceIndex } from "@modelscript/modelica/factory";
import { createWasmParser } from "@modelscript/modelica/parser";
import {
  computeSemanticBlastRadius,
  extractLightweightSymbolIndexFromSource,
  mergeClaimStores,
  parseClaimStoreJsonLd,
  type OntologySymbolIndex,
  type PolyglotOntologyAuditSource,
} from "@modelscript/ontology";
import { buildSysML2DiagramData, createSysML2WorkspaceIndex } from "@modelscript/sysml2/factory";
import { execFile, execFileSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import type { Argv, CommandModule } from "yargs";
import { CliError } from "../util/cli-error.js";
import { getModelicaParser } from "../util/parser-bootstrap.js";

const require = createRequire(import.meta.url);

interface PrDiffArgs {
  file?: string | undefined;
  base?: string | undefined;
  head?: string | undefined;
  format?: string | undefined;
  output?: string | undefined;
  view?: string | undefined;
  breakingOnly?: boolean | undefined;
  "breaking-only"?: boolean | undefined;
  semantic?: boolean | undefined;
  open?: boolean | undefined;
}

/**
 * Executes a Git command safely and returns stdout trimmed, or empty string on error.
 */
function runGit(args: string[], cwd: string = process.cwd()): string {
  try {
    return execFileSync("git", args, { cwd, encoding: "utf-8", stdio: ["pipe", "pipe", "ignore"] }).trim();
  } catch {
    return "";
  }
}

/**
 * Gets relative path from Git repository root.
 */
function getGitRelativePath(absolutePath: string, repoRoot: string): string {
  return path.relative(repoRoot, absolutePath).replace(/\\/g, "/");
}

export const PrDiff: CommandModule<{}, PrDiffArgs> = {
  command: "pr-diff [file]",
  describe: "Compute visual and semantic pull request diff across Git revisions (SysML v2, Modelica)",
  builder: (yargs) => {
    return yargs
      .positional("file", {
        description: "Path to model file to diff (optional; auto-detects changed model files if omitted)",
        type: "string",
      })
      .option("base", {
        alias: "b",
        description: "Base Git reference (branch, tag, or commit hash)",
        type: "string",
        default: "HEAD~1",
      })
      .option("head", {
        description: "Head Git reference (branch, commit hash, or omit for working tree)",
        type: "string",
      })
      .option("format", {
        alias: "f",
        description: "Output format for the visual diff",
        choices: ["visual-html", "visual-svg", "pr-comment", "json", "terminal"],
        default: "visual-html",
      })
      .option("output", {
        alias: "o",
        description: "Output file path (defaults to stdout or visual-diff.html / visual-diff.svg)",
        type: "string",
      })
      .option("view", {
        alias: "v",
        description: "SysML v2 viewpoint projection filter (e.g. All, BDD, IBD, StateMachine)",
        type: "string",
        default: "All",
      })
      .option("breaking-only", {
        description: "Only report breaking changes",
        type: "boolean",
        default: false,
      })
      .option("semantic", {
        description: "Compute BFO/IOF semantic blast radius and selective CI verification targets across changed files",
        type: "boolean",
        default: false,
      })
      .option("open", {
        description: "Automatically open generated visual HTML in default web browser",
        type: "boolean",
        default: false,
      }) as unknown as Argv<PrDiffArgs>;
  },
  handler: async (args) => {
    const cwd = process.cwd();
    const repoRoot = runGit(["rev-parse", "--show-toplevel"], cwd) || cwd;

    const baseRef = args.base || "HEAD~1";
    const headRef = args.head;
    const format = args.format || "visual-html";
    const viewName = args.view || "All";

    if (args.semantic) {
      const SEMANTIC_EXT_LANG: Record<string, string> = {
        ".mo": "modelica",
        ".sysml": "sysml2",
        ".sysml2": "sysml2",
        ".kerml": "sysml2",
        ".cir": "spice",
        ".sp": "spice",
        ".spice": "spice",
        ".urdf": "urdf",
        ".step": "step",
        ".stp": "step",
        ".sbml": "sbml",
        ".pscx": "pscad",
        ".ifc": "ifc",
      };
      const gitDiffArgs = headRef ? ["diff", "--name-only", baseRef, headRef] : ["diff", "--name-only", baseRef];
      const changedFiles = args.file
        ? [path.resolve(cwd, args.file)]
        : runGit(gitDiffArgs, repoRoot)
            .split("\n")
            .map((f) => f.trim())
            .filter((f) => Boolean(SEMANTIC_EXT_LANG[path.extname(f).toLowerCase()]))
            .map((f) => path.resolve(repoRoot, f));

      const baseSources: PolyglotOntologyAuditSource[] = [];
      const headSources: PolyglotOntologyAuditSource[] = [];
      let moParser: Awaited<ReturnType<typeof createWasmParser>>["parser"] | undefined;
      let sysmlParser: Awaited<ReturnType<typeof createWasmParser>>["parser"] | undefined;

      const indexSource = async (langId: string, filePath: string, content: string): Promise<OntologySymbolIndex> => {
        if (!content.trim()) {
          return { symbols: new Map(), byName: new Map(), childrenOf: new Map() };
        }
        if (langId === "modelica") {
          if (!moParser) {
            moParser = (await getModelicaParser()).parser;
          }
          const ws = createModelicaWorkspaceIndex();
          const tree = moParser.parse(content);
          if (tree) {
            ws.register(
              filePath,
              () => tree.rootNode as unknown as ReturnType<NonNullable<Parameters<typeof ws.register>[1]>>,
            );
            await ws.getIndexAsync();
            return ws.getFileIndex(filePath) as unknown as OntologySymbolIndex;
          }
        } else if (langId === "sysml2") {
          if (!sysmlParser) {
            sysmlParser = (await createWasmParser(require.resolve("@modelscript/sysml2/parser.tables.bin"))).parser;
          }
          const ws = createSysML2WorkspaceIndex();
          const tree = sysmlParser.parse(content);
          if (tree) {
            ws.register(
              filePath,
              () => tree.rootNode as unknown as ReturnType<NonNullable<Parameters<typeof ws.register>[1]>>,
            );
            await ws.getIndexAsync();
            return ws.getFileIndex(filePath) as unknown as OntologySymbolIndex;
          }
        }
        return extractLightweightSymbolIndexFromSource(content, langId, filePath);
      };

      for (const fPath of changedFiles) {
        const langId = SEMANTIC_EXT_LANG[path.extname(fPath).toLowerCase()];
        if (!langId) continue;
        const rel = getGitRelativePath(fPath, repoRoot);
        const baseText = runGit(["show", `${baseRef}:${rel}`], repoRoot);
        const headText = headRef
          ? runGit(["show", `${headRef}:${rel}`], repoRoot)
          : fs.existsSync(fPath)
            ? fs.readFileSync(fPath, "utf-8")
            : "";

        baseSources.push({
          langId,
          uri: fPath,
          sourceText: baseText,
          symbolIndex: await indexSource(langId, fPath, baseText),
        });
        headSources.push({
          langId,
          uri: fPath,
          sourceText: headText,
          symbolIndex: await indexSource(langId, fPath, headText),
        });
      }

      const blast = computeSemanticBlastRadius({
        baseSources,
        headSources,
        changedUris: changedFiles,
      });

      const outText = format === "json" ? JSON.stringify(blast, null, 2) : blast.markdownSummary;
      if (args.output) {
        fs.writeFileSync(path.resolve(cwd, args.output), outText, "utf-8");
      } else {
        console.log(outText);
      }
      return;
    }

    // 1. Identify target file(s)
    let targetFiles: string[] = [];

    if (args.file) {
      targetFiles = [path.resolve(cwd, args.file)];
    } else {
      // Auto-detect changed model files between base and head
      const gitDiffArgs = headRef ? ["diff", "--name-only", baseRef, headRef] : ["diff", "--name-only", baseRef];
      const diffOutput = runGit(gitDiffArgs, repoRoot);

      if (diffOutput) {
        targetFiles = diffOutput
          .split("\n")
          .map((f) => f.trim())
          .filter((f) => f.endsWith(".sysml") || f.endsWith(".mo"))
          .map((f) => path.resolve(repoRoot, f));
      }
    }

    if (targetFiles.length === 0 || !targetFiles[0]) {
      console.log("No changed .sysml or .mo files detected between", baseRef, "and", headRef || "working tree");
      return;
    }

    const targetFile: string = targetFiles[0];
    const gitRelPath = getGitRelativePath(targetFile, repoRoot);
    const fileName = path.basename(targetFile);

    // 2. Fetch Base and Head file contents
    const baseContent = runGit(["show", `${baseRef}:${gitRelPath}`], repoRoot);
    let headContent = "";

    if (headRef) {
      headContent = runGit(["show", `${headRef}:${gitRelPath}`], repoRoot);
    } else if (fs.existsSync(targetFile)) {
      headContent = fs.readFileSync(targetFile, "utf-8");
    }

    if (!baseContent && !headContent) {
      throw new CliError(`Error: Could not retrieve content for ${gitRelPath} at base '${baseRef}' or head.`, {
        exitCode: 1,
        code: "CONTENT_NOT_FOUND",
      });
    }

    const isSysml = targetFile.endsWith(".sysml");

    // 3. Parse ASTs and Build Diagrams
    type DiffDiagramInput = Parameters<typeof buildVisualDiffGraph>[0];
    let baseDiagram: DiffDiagramInput = null;
    let headDiagram: DiffDiagramInput = null;

    if (isSysml) {
      let sysmlWasmPath: string;
      try {
        sysmlWasmPath = require.resolve("@modelscript/sysml2/parser.tables.bin");
      } catch {
        sysmlWasmPath = path.resolve(import.meta.dirname, "../../../../languages/sysml2/dist/parser.tables.bin");
      }
      const { createWasmParser } = await import("@modelscript/dsl/bindings");
      const res = await createWasmParser(sysmlWasmPath);
      const parser = res.parser;

      if (baseContent) {
        const baseAst = parser.parse(baseContent)?.rootNode;
        const baseWIdx = createSysML2WorkspaceIndex();
        baseWIdx.register(targetFile, () => baseAst);
        const baseIndex = await baseWIdx.getIndexAsync();
        baseDiagram = buildSysML2DiagramData(
          baseIndex as unknown as Parameters<typeof buildSysML2DiagramData>[0],
          targetFile,
          undefined,
          viewName,
        ) as unknown as DiffDiagramInput;
      }

      if (headContent) {
        const headAst = parser.parse(headContent)?.rootNode;
        const headWIdx = createSysML2WorkspaceIndex();
        headWIdx.register(targetFile, () => headAst);
        const headIndex = await headWIdx.getIndexAsync();
        headDiagram = buildSysML2DiagramData(
          headIndex as unknown as Parameters<typeof buildSysML2DiagramData>[0],
          targetFile,
          undefined,
          viewName,
        ) as unknown as DiffDiagramInput;
      }
    } else {
      const { GenericModelicaBridge } = await import("@modelscript/sysml2");
      const buildMoDiagram = (src: string): DiffDiagramInput => {
        if (!src.trim()) return null;
        const parsed = GenericModelicaBridge.parseModelicaToSysML2(src);
        const nodes: Array<{ id: string; type: string; properties: { values: Record<string, unknown> } }> = [];
        for (const attr of parsed.attributes) {
          nodes.push({
            id: attr.name,
            type: "attribute",
            properties: {
              values: {
                name: attr.name,
                type: attr.type,
                defaultValue: attr.defaultValue,
              },
            },
          });
        }
        for (const part of parsed.parts || []) {
          nodes.push({
            id: part.name,
            type: "part",
            properties: {
              values: {
                name: part.name,
                type: part.type,
              },
            },
          });
        }
        for (const port of parsed.ports) {
          nodes.push({
            id: port.name,
            type: "port",
            properties: {
              values: {
                name: port.name,
                type: port.type,
                direction: port.direction,
              },
            },
          });
        }
        const edges = parsed.connections.map((c, idx) => ({
          id: `conn_${idx}_${c.source}_${c.target}`,
          source: c.source.split(".")[0] || c.source,
          target: c.target.split(".")[0] || c.target,
        }));
        return { nodes, edges } as unknown as DiffDiagramInput;
      };
      baseDiagram = buildMoDiagram(baseContent);
      headDiagram = buildMoDiagram(headContent);
    }

    // 4. Construct Stabilized Visual Diff Graph
    const diffData = buildVisualDiffGraph(baseDiagram, headDiagram, {
      padding: 40,
      iterations: 25,
    });
    const breakingOnly = Boolean(args.breakingOnly ?? args["breaking-only"]);
    if (breakingOnly) {
      diffData.nodes = diffData.nodes.filter((n) => n.isBreaking || n.diffStatus === "deleted");
      diffData.edges = diffData.edges.filter((e) => e.isBreaking || e.diffStatus === "deleted");
    }

    const title = `Visual PR Diff: ${fileName}`;
    const displayHead = headRef || "working tree";

    // 5. Output Format Rendering
    if (format === "visual-html") {
      const html = renderVisualDiffToHtml(diffData, {
        title,
        baseRef,
        headRef: displayHead,
        repoName: path.basename(repoRoot),
      });

      const outFile = args.output || path.resolve(cwd, `visual-diff-${fileName}.html`);
      fs.writeFileSync(outFile, html, "utf-8");
      console.log(`\x1b[32m✔ Visual PR Diff HTML generated:\x1b[0m ${outFile}`);
      console.log(
        `  Added: +${diffData.stats.addedNodes} | Deleted: −${diffData.stats.deletedNodes} | Modified: ~${diffData.stats.modifiedNodes} | Breaking: ${diffData.stats.breakingChanges}`,
      );

      if (args.open) {
        if (process.platform === "win32") {
          if (/[&|<>^"`\r\n]/.test(outFile)) {
            console.warn(`Could not automatically open browser for unsafe path: ${outFile}`);
          } else {
            execFile("rundll32.exe", ["url.dll,FileProtocolHandler", outFile], { shell: false }).on("error", () => {
              console.warn(`Could not automatically open browser for: ${outFile}`);
            });
          }
        } else {
          const opener = process.platform === "darwin" ? "open" : "xdg-open";
          execFile(opener, [outFile], { shell: false }).on("error", () => {
            console.warn(`Could not automatically open browser for: ${outFile}`);
          });
        }
      }
    } else if (format === "visual-svg") {
      const svg = renderVisualDiffToSvg(diffData, {
        title: `${title} (${baseRef} ➔ ${displayHead})`,
      });

      const outFile = args.output || path.resolve(cwd, `visual-diff-${fileName}.svg`);
      fs.writeFileSync(outFile, svg, "utf-8");
      console.log(`\x1b[32m✔ Visual PR Diff SVG generated:\x1b[0m ${outFile}`);
    } else if (format === "pr-comment") {
      // Markdown PR Review Comment for GitHub/GitLab
      const hasBreaking = diffData.stats.breakingChanges > 0;
      const statusIcon = hasBreaking ? "⚠️" : "✅";

      let comment = `### ${statusIcon} ModelScript SysML v2 Visual PR Review: \`${fileName}\`\n\n`;
      comment += `Comparing base **\`${baseRef}\`** ➔ head **\`${displayHead}\`**\n\n`;
      comment += `| Metric | Count | Details |\n`;
      comment += `| :--- | :---: | :--- |\n`;
      comment += `| 🟢 **Added Elements** | \`+${diffData.stats.addedNodes}\` | New parts, ports, and allocations |\n`;
      comment += `| 🔴 **Deleted Elements** | \`−${diffData.stats.deletedNodes}\` | Removed subsystem components |\n`;
      comment += `| 🟡 **Modified Elements** | \`~${diffData.stats.modifiedNodes}\` | Attribute or structural updates |\n`;
      comment += `| ⚡ **Breaking Changes** | \`${diffData.stats.breakingChanges}\` | ${hasBreaking ? "**Review Required**: interface or causality breaking shifts" : "No breaking interface changes"} |\n\n`;

      const modifiedNodes = diffData.nodes.filter((n) => n.diffStatus === "modified");
      if (modifiedNodes.length > 0) {
        comment += `<details>\n<summary><b>🔍 Detailed Element Modifications (${modifiedNodes.length})</b></summary>\n\n`;
        comment += `| Component | Breaking? | Property Deltas |\n`;
        comment += `| :--- | :---: | :--- |\n`;
        for (const mn of modifiedNodes) {
          const name = mn.properties?.values?.["name"] || mn.id;
          const changes = (mn.propertyChanges || [])
            .map((c) => `\`${c.key}\`: ${JSON.stringify(c.oldValue)} ➔ ${JSON.stringify(c.newValue)}`)
            .join("<br>");
          comment += `| \`${name}\` | ${mn.isBreaking ? "⚠️ **YES**" : "No"} | ${changes || "Port configuration changed"} |\n`;
        }
        comment += `\n</details>\n\n`;
      }

      // Append BFO/IOF Digital Thread Claims & Budget Delta section if claims exist
      try {
        const claimFiles: string[] = [];
        const monoClaims = path.join(cwd, ".modelscript", "claims.jsonld");
        const shardsDir = path.join(cwd, ".modelscript", "claims");
        if (fs.existsSync(monoClaims)) claimFiles.push(monoClaims);
        if (fs.existsSync(shardsDir) && fs.statSync(shardsDir).isDirectory()) {
          for (const entry of fs.readdirSync(shardsDir)) {
            if (entry.endsWith(".jsonld")) claimFiles.push(path.join(shardsDir, entry));
          }
        }
        if (claimFiles.length > 0) {
          const stores = claimFiles.map((f) => parseClaimStoreJsonLd(fs.readFileSync(f, "utf-8")));
          const merged = stores.length === 1 ? stores[0]! : mergeClaimStores(stores);
          const baseName = path.basename(fileName).toLowerCase();
          const relevant = merged.claims.filter(
            (c) =>
              c.source.uri.toLowerCase().includes(baseName) ||
              (c.target?.symbolUri.toLowerCase().includes(baseName) ?? false),
          );
          if (relevant.length > 0) {
            const conflicts = relevant.filter((c) => c.verification.status === "conflict").length;
            comment += `### 🔗 Digital Thread Claims & Budget Impact (${relevant.length} linked, ${conflicts} conflict)\n\n`;
            comment += `| Claim | Target Symbol | Status | Source |\n`;
            comment += `| :--- | :--- | :---: | :--- |\n`;
            for (const c of relevant) {
              const badge =
                c.verification.status === "conflict"
                  ? "🔴 CONFLICT"
                  : c.verification.status === "pass"
                    ? "🟢 PASS"
                    : `🟡 ${c.verification.status.toUpperCase()}`;
              comment += `| \`${c.claim.statement}\` | \`${c.target?.symbolName ?? "ungrounded"}\` | ${badge} | \`${c.source.uri}\` |\n`;
            }
            comment += `\n`;
          }
        }
      } catch {
        // Non-fatal digital thread PR summary error
      }

      comment += `> 💡 *Generated by [ModelScript](https://github.com/modelscript/modelscript) Visual PR Diff Engine.*\n`;

      if (args.output) {
        fs.writeFileSync(path.resolve(cwd, args.output), comment, "utf-8");
        console.log(`\x1b[32m✔ PR Comment Markdown written to:\x1b[0m ${args.output}`);
      } else {
        console.log(comment);
      }
    } else if (format === "json") {
      const outputJson = {
        file: fileName,
        base: baseRef,
        head: displayHead,
        stats: diffData.stats,
        nodes: diffData.nodes.map((n) => ({
          id: n.id,
          name: n.properties?.values?.["name"] || n.id,
          diffStatus: n.diffStatus,
          isBreaking: n.isBreaking,
          changes: n.propertyChanges,
        })),
        edges: diffData.edges.map((e) => ({
          id: e.id,
          diffStatus: e.diffStatus,
          isBreaking: e.isBreaking,
        })),
      };
      if (args.output) {
        fs.writeFileSync(path.resolve(cwd, args.output), JSON.stringify(outputJson, null, 2), "utf-8");
        console.log(`\x1b[32m✔ Diff JSON written to:\x1b[0m ${args.output}`);
      } else {
        console.log(JSON.stringify(outputJson, null, 2));
      }
    } else {
      // Terminal format
      console.log(`\x1b[1mModelScript Visual PR Diff:\x1b[0m ${fileName}`);
      console.log(`Base: ${baseRef}  ➔  Head: ${displayHead}`);
      console.log(`─────────────────────────────────────────────────────────────`);
      for (const n of diffData.nodes) {
        const name = n.properties?.values?.["name"] || n.id;
        if (n.diffStatus === "added") {
          console.log(`  \x1b[32m+ [ADDED]\x1b[0m   ${name}`);
        } else if (n.diffStatus === "deleted") {
          console.log(`  \x1b[31m- [DELETED]\x1b[0m ${name} \x1b[31m(BREAKING)\x1b[0m`);
        } else if (n.diffStatus === "modified") {
          const brk = n.isBreaking ? ` \x1b[31m(BREAKING)\x1b[0m` : "";
          console.log(`  \x1b[33m~ [MODIFIED]\x1b[0m ${name}${brk}`);
        }
      }
      console.log(`─────────────────────────────────────────────────────────────`);
      console.log(
        `Summary: +${diffData.stats.addedNodes} Added, −${diffData.stats.deletedNodes} Deleted, ~${diffData.stats.modifiedNodes} Modified (${diffData.stats.breakingChanges} Breaking)`,
      );
    }
  },
};
