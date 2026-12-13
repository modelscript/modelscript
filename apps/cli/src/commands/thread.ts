// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  findClaimsForSymbol,
  markStaleClaimsForSource,
  type ClaimRecord,
  type ClaimStoreDocument,
} from "@modelscript/ontology";
import {
  computeCorrespondenceImpact,
  createCorrespondencePagedStore,
  persistCorrespondenceGraphToPagedStore,
  queryCorrespondenceNeighborsFromPagedStore,
  renderCorrespondenceMermaid,
  traceCorrespondenceSymbol,
} from "@modelscript/runtime";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { Argv, CommandModule } from "yargs";
import { loadWorkspaceClaimStore } from "../util/claim-store-io.js";
import { CliError } from "../util/cli-error.js";
import { evaluateFilesWithLanguageIndexers } from "../util/correspondence-workspace.js";

const EE_WORKSPACE_EXTENSIONS = [
  ".dbc",
  ".arxml",
  ".c",
  ".h",
  ".kicad_sch",
  ".wireviz.yml",
  ".wv.yml",
  ".kbl",
  ".vec",
  ".ldf",
  ".a2l",
  ".variants.json",
] as const;

export function isEeWorkspaceFile(filePath: string): boolean {
  const lower = filePath.toLowerCase().replace(/\\/g, "/");
  return (
    lower === "bom_variants.json" ||
    lower.endsWith("/bom_variants.json") ||
    EE_WORKSPACE_EXTENSIONS.some((ext) => lower.endsWith(ext))
  );
}

export function collectEeWorkspaceFiles(rootDir: string): Array<{ path: string; content: string }> {
  const out: Array<{ path: string; content: string }> = [];
  if (!fs.existsSync(rootDir)) return out;
  const walk = (dir: string) => {
    const stat = fs.statSync(dir);
    if (stat.isFile()) {
      if (isEeWorkspaceFile(dir)) {
        out.push({
          path: path.relative(process.cwd(), dir) || path.basename(dir),
          content: fs.readFileSync(dir, "utf-8"),
        });
      }
      return;
    }
    if (!stat.isDirectory()) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (["node_modules", "dist", ".git", "build", "coverage", ".cache", "testsuite"].includes(entry.name)) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile() && isEeWorkspaceFile(entry.name)) {
        out.push({
          path: path.relative(process.cwd(), full) || entry.name,
          content: fs.readFileSync(full, "utf-8"),
        });
      }
    }
  };
  walk(rootDir);
  return out.sort((a, b) => a.path.localeCompare(b.path));
}

interface ThreadArgs {
  store: string;
  impact?: string | undefined;
  trace?: string | undefined;
  workspace: string;
  variant?: string | undefined;
  persistGraph?: string | undefined;
  queryGraph?: string | undefined;
  budgets: boolean;
  dossier?: string | undefined;
  bundle?: string | undefined;
  mermaid: boolean;
  strict: boolean;
  json: boolean;
}

function renderMermaidGraph(store: ClaimStoreDocument): string {
  const lines: string[] = ["flowchart LR"];
  const seenNodes = new Set<string>();
  const safeId = (prefix: string, raw: string) => `${prefix}_${raw.replace(/[^a-zA-Z0-9_]/g, "_").slice(0, 48)}`;

  for (const rec of store.claims) {
    const srcId = safeId("src", rec.source.uri);
    const claimId = safeId("clm", rec.id);
    if (!seenNodes.has(srcId)) {
      seenNodes.add(srcId);
      lines.push(`  ${srcId}["${rec.source.uri.replace(/"/g, "'")}"]`);
    }
    const loc =
      rec.anchor.page !== undefined
        ? `p.${rec.anchor.page}`
        : rec.anchor.lineRange
          ? `L${rec.anchor.lineRange[0]}`
          : "doc";
    const status = rec.verification.status.toUpperCase();
    lines.push(`  ${claimId}["${rec.claim.statement.replace(/"/g, "'")} (${status})"]`);
    lines.push(`  ${srcId} -->|"${loc}"| ${claimId}`);
    if (rec.target) {
      const tgtId = safeId("tgt", rec.target.symbolUri);
      if (!seenNodes.has(tgtId)) {
        seenNodes.add(tgtId);
        lines.push(`  ${tgtId}["${rec.target.symbolUri.replace(/"/g, "'")}"]`);
      }
      lines.push(`  ${claimId} -->|"iof:isAbout"| ${tgtId}`);
    }
  }
  return lines.join("\n");
}

function persistReportToPagedGraph(
  outPath: string,
  report: Awaited<ReturnType<typeof evaluateFilesWithLanguageIndexers>>,
): { path: string; triplesInserted: number } {
  const absOut = path.resolve(process.cwd(), outPath);
  fs.mkdirSync(path.dirname(absOut), { recursive: true });
  const paged = createCorrespondencePagedStore();
  paged.attachFile(absOut);
  const { triplesInserted } = persistCorrespondenceGraphToPagedStore(report, paged);
  paged.flush();
  paged.close();
  return { path: outPath, triplesInserted };
}

function queryPersistedPagedGraph(
  graphPath: string,
  query?: string | undefined,
): {
  graphPath: string;
  query: string | null;
  totalNodes: number;
  matches: Array<{
    nodeId: string;
    name: string;
    neighbors: Array<{ predicate: string; targetId: string }>;
  }>;
} {
  const absGraph = path.resolve(process.cwd(), graphPath);
  if (!fs.existsSync(absGraph)) {
    throw new CliError(`Persisted correspondence graph not found at ${graphPath}`, {
      exitCode: 1,
      code: "GRAPH_NOT_FOUND",
    });
  }
  const paged = createCorrespondencePagedStore();
  paged.attachFile(absGraph);
  try {
    const nameQuads = paged.findQuads({ predicate: "ms:name" });
    const needle = query?.trim().toLowerCase() ?? "";
    const matchedIds: Array<{ nodeId: string; name: string }> = [];
    const seen = new Set<string>();
    for (const q of nameQuads) {
      const nodeId = String(paged.decodeTerm(q.subjectId) ?? "");
      const name = String(paged.decodeTerm(q.objectId) ?? "");
      if (!nodeId || seen.has(nodeId)) continue;
      if (!needle || name.toLowerCase().includes(needle) || nodeId.toLowerCase().includes(needle)) {
        seen.add(nodeId);
        matchedIds.push({ nodeId, name });
      }
    }
    const matches = matchedIds.slice(0, 50).map((m) => ({
      nodeId: m.nodeId,
      name: m.name,
      neighbors: queryCorrespondenceNeighborsFromPagedStore(paged, m.nodeId),
    }));
    return {
      graphPath,
      query: query ?? null,
      totalNodes: nameQuads.length,
      matches,
    };
  } finally {
    paged.close();
  }
}

export const Thread: CommandModule<{}, ThreadArgs> = {
  command: "thread",
  describe: "Audit the local BFO/IOF digital thread (.modelscript/claims.jsonld) for conflicts and stale sources",
  builder: (yargs) => {
    return yargs
      .option("store", {
        description: "Path to BFO/IOF claims JSON-LD store",
        type: "string",
        default: ".modelscript/claims.jsonld",
      })
      .option("impact", {
        description: "Compute bidirectional blast radius for a changed spec, symbol, or model file",
        type: "string",
      })
      .option("trace", {
        description:
          "Trace a signal, symbol, connector, or wire end-to-end across C, AUTOSAR, CAN-DBC, KiCad, Harness & Claims",
        type: "string",
      })
      .option("workspace", {
        description: "Workspace directory to scan for cross-language E/E and harness artifacts",
        type: "string",
        default: ".",
      })
      .option("variant", {
        description: "Filter claims to a specific product variant or BOM configuration (e.g. Rev3-EU)",
        type: "string",
      })
      .option("persist-graph", {
        description: "Persist evaluated cross-language correspondence graph to a PagedStorageEngine binary index file",
        type: "string",
      })
      .option("query-graph", {
        description:
          "Query a previously persisted PagedStorageEngine correspondence graph file (pair with --trace or --impact)",
        type: "string",
      })
      .option("budgets", {
        description: "Print a Mass / Power / Cost / Electrical parameter budget rollup table",
        type: "boolean",
        default: false,
      })
      .option("dossier", {
        description: "Export an auditable Requirement Verification Matrix / Design History File (.md or .json)",
        type: "string",
      })
      .option("bundle", {
        description: "Export a portable, self-contained Digital Thread bundle (.msbundle.json) for sharing",
        type: "string",
      })
      .option("mermaid", {
        description: "Output traceability graph as a Mermaid flowchart",
        type: "boolean",
        default: false,
      })
      .option("strict", {
        description: "Exit with code 1 if any conflict, stale, or ungrounded claim exists",
        type: "boolean",
        default: false,
      })
      .option("json", {
        description: "Emit machine-readable JSON audit report",
        type: "boolean",
        default: false,
      }) as unknown as Argv<ThreadArgs>;
  },
  handler: async (args) => {
    const explicitStoreArg = args.store !== ".modelscript/claims.jsonld" ? args.store : undefined;
    const { store: loadedClaimStore, errors: storeErrors } = loadWorkspaceClaimStore(process.cwd(), explicitStoreArg);
    if (storeErrors.length > 0 && !args.trace && !args.persistGraph && !args.queryGraph) {
      throw new CliError(`Corrupt claim store '${storeErrors[0]!.file}': ${storeErrors[0]!.message}`, {
        exitCode: 1,
        code: "CLAIM_STORE_CORRUPT",
      });
    }

    if (!loadedClaimStore && !args.trace && !args.impact && !args.persistGraph && !args.queryGraph) {
      throw new CliError(`Claim store not found at ${args.store}. Run 'msx ingest <spec> <model> --apply' first.`, {
        exitCode: 1,
        code: "CLAIM_STORE_NOT_FOUND",
      });
    }

    let store: ClaimStoreDocument | null = loadedClaimStore;
    const checkedSources = new Set<string>();
    const sourceFreshness = new Map<string, "fresh" | "stale" | "missing">();

    if (store) {
      for (const rec of store.claims) {
        const uri = rec.source.uri;
        if (checkedSources.has(uri)) continue;
        checkedSources.add(uri);
        const absPath = path.resolve(process.cwd(), uri);
        if (!fs.existsSync(absPath)) {
          sourceFreshness.set(uri, "missing");
          continue;
        }
        const st = fs.statSync(absPath);
        if (
          rec.source.size !== undefined &&
          rec.source.mtimeMs !== undefined &&
          st.size === rec.source.size &&
          Math.floor(st.mtimeMs) === Math.floor(rec.source.mtimeMs)
        ) {
          sourceFreshness.set(uri, "fresh");
          continue;
        }
        const currentHash = crypto.createHash("sha256").update(fs.readFileSync(absPath)).digest("hex");
        if (currentHash !== rec.source.sha256) {
          sourceFreshness.set(uri, "stale");
          store = markStaleClaimsForSource(store, uri, currentHash);
        } else {
          sourceFreshness.set(uri, "fresh");
        }
      }

      if (args.variant) {
        const vNeedle = args.variant.trim().toLowerCase();
        store = {
          ...store,
          claims: store.claims.filter(
            (rec) =>
              !rec.claim.variants ||
              rec.claim.variants.length === 0 ||
              rec.claim.variants.some((v) => v.toLowerCase() === vNeedle),
          ),
        };
      }
    }

    if (args.queryGraph) {
      const queryTarget = args.trace ?? args.impact;
      const result = queryPersistedPagedGraph(args.queryGraph, queryTarget);
      if (args.json) {
        console.log(JSON.stringify(result, null, 2));
      } else {
        console.log(
          `\nPagedStorageEngine Graph Query (${args.queryGraph}, ${result.totalNodes} persisted nodes${result.query ? `, query='${result.query}'` : ""})`,
        );
        for (const m of result.matches) {
          console.log(`  Node ${m.name} (${m.nodeId}): ${m.neighbors.length} triples`);
        }
        console.log();
      }
      return;
    }

    if (args.trace) {
      const workspaceDir = path.resolve(process.cwd(), args.workspace ?? ".");
      const eeFiles = collectEeWorkspaceFiles(workspaceDir);
      const report = await evaluateFilesWithLanguageIndexers(eeFiles, { variant: args.variant });
      const persistedGraph = args.persistGraph ? persistReportToPagedGraph(args.persistGraph, report) : undefined;
      const chains = traceCorrespondenceSymbol(report, args.trace);
      const needle = args.trace.trim().toLowerCase();
      const matchingClaims = store
        ? Array.from(
            new Map(
              [
                ...findClaimsForSymbol(store, args.trace),
                ...store.claims.filter(
                  (c) =>
                    c.claim.subjectHint.toLowerCase().includes(needle) ||
                    c.claim.statement.toLowerCase().includes(needle) ||
                    c.target?.symbolName.toLowerCase().includes(needle),
                ),
              ].map((c) => [c.id, c]),
            ).values(),
          )
        : [];
      const relatedDiagnostics = report.diagnostics.filter(
        (d) =>
          d.symbol?.toLowerCase().includes(needle) ||
          d.relatedSymbols?.some((s) => s.toLowerCase().includes(needle)) ||
          chains.some((ch) => ch.hops.some((h) => h.name === d.symbol)),
      );

      if (args.json) {
        console.log(
          JSON.stringify(
            {
              query: args.trace,
              workspace: path.relative(process.cwd(), workspaceDir) || ".",
              fileCount: eeFiles.length,
              chains,
              matchingClaims,
              diagnostics: relatedDiagnostics,
              coordinatorSat: report.coordinatorSat,
              axiomsCount: report.axiomsCount,
              tggSlotsCount: report.tggSlotsCount,
              ...(persistedGraph ? { persistedGraph } : {}),
            },
            null,
            2,
          ),
        );
      } else if (args.mermaid) {
        console.log(renderCorrespondenceMermaid(chains, args.trace));
      } else {
        console.log(`\nEnd-to-End TGG Trace for '${args.trace}' (${eeFiles.length} E/E files scanned)`);
        if (chains.length === 0) {
          console.log("  No cross-layer TGG chains found matching symbol.");
        } else {
          for (const ch of chains) {
            console.log(`  Chain [${ch.languages.join(" -> ")}]:`);
            ch.hops.forEach((hop, idx) => {
              const loc = hop.line ? `:${hop.line}` : "";
              const via = hop.edgeRule ? ` via ${hop.edgeRule}` : "";
              const prefix = idx === 0 ? "    " : "    ──▶ ";
              console.log(`${prefix}[${hop.language}] ${hop.kind}:${hop.name} (${hop.filePath}${loc})${via}`);
            });
          }
        }
        if (matchingClaims.length > 0) {
          console.log(`  Governing BFO/IOF Claims (${matchingClaims.length}):`);
          for (const c of matchingClaims) {
            console.log(`    [${c.verification.status.toUpperCase()}] ${c.claim.statement} (${c.source.uri})`);
          }
        }
        if (relatedDiagnostics.length > 0) {
          console.log(`  Theory Coordinator Diagnostics (${relatedDiagnostics.length}):`);
          for (const d of relatedDiagnostics) {
            console.log(`    [${d.code}/${d.severity.toUpperCase()}] ${d.message}`);
          }
        }
        console.log();
      }
      if (args.strict && (!report.isValid || report.errorCount > 0)) {
        process.exitCode = 1;
      }
      return;
    }

    if (!store && args.impact) {
      const workspaceDir = path.resolve(process.cwd(), args.workspace ?? ".");
      const eeFiles = collectEeWorkspaceFiles(workspaceDir);
      const report = await evaluateFilesWithLanguageIndexers(eeFiles, { variant: args.variant });
      const persistedGraph = args.persistGraph ? persistReportToPagedGraph(args.persistGraph, report) : undefined;
      const eeImpact = computeCorrespondenceImpact(report, args.impact);
      if (args.json) {
        console.log(
          JSON.stringify(
            {
              impactQuery: args.impact,
              impactedClaimCount: 0,
              affectedSources: [],
              affectedTargets: eeImpact.impactedFiles,
              claims: [],
              eeImpact,
              ...(persistedGraph ? { persistedGraph } : {}),
            },
            null,
            2,
          ),
        );
      } else {
        console.log(`\nBlast-Radius Impact Analysis for '${args.impact}'`);
        console.log(
          `  Impacted E/E nodes: ${eeImpact.impactedNodes.length} (${eeImpact.impactedLanguages.join(", ") || "none"})`,
        );
        console.log(`  Impacted files:     ${eeImpact.impactedFiles.join(", ") || "none"}`);
        if (persistedGraph) {
          console.log(`  Persisted graph:    ${persistedGraph.path} (${persistedGraph.triplesInserted} triples)`);
        }
        console.log();
      }
      if (args.strict && eeImpact.affectedDiagnostics.some((d) => d.severity === "error")) {
        process.exitCode = 1;
      }
      return;
    }

    if (args.persistGraph && !args.trace && !args.impact) {
      const workspaceDir = path.resolve(process.cwd(), args.workspace ?? ".");
      const eeFiles = collectEeWorkspaceFiles(workspaceDir);
      const report = await evaluateFilesWithLanguageIndexers(eeFiles, { variant: args.variant });
      const persistedGraph = persistReportToPagedGraph(args.persistGraph, report);
      if (args.json) {
        console.log(
          JSON.stringify(
            {
              workspace: path.relative(process.cwd(), workspaceDir) || ".",
              fileCount: eeFiles.length,
              nodeCount: report.nodes.length,
              edgeCount: report.edges.length,
              persistedGraph,
            },
            null,
            2,
          ),
        );
      } else {
        console.log(
          `✓ Persisted correspondence graph (${report.nodes.length} nodes, ${report.edges.length} edges, ${persistedGraph.triplesInserted} triples) to ${persistedGraph.path}`,
        );
      }
      if (args.strict && (!report.isValid || report.errorCount > 0)) {
        process.exitCode = 1;
      }
      return;
    }

    if (!store) {
      throw new CliError(`Claim store not found at ${args.store}. Run 'msx ingest <spec> <model> --apply' first.`, {
        exitCode: 1,
        code: "CLAIM_STORE_NOT_FOUND",
      });
    }

    if (args.dossier) {
      const outPath = path.resolve(process.cwd(), args.dossier);
      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      const passCount = store.claims.filter((c) => c.verification.status === "pass").length;
      const conflictCount = store.claims.filter((c) => c.verification.status === "conflict").length;
      const waivedCount = store.claims.filter((c) => c.verification.status === "waived").length;
      if (outPath.endsWith(".json")) {
        fs.writeFileSync(
          outPath,
          JSON.stringify(
            {
              generatedAt: new Date().toISOString(),
              variant: args.variant ?? "all",
              summary: { total: store.claims.length, pass: passCount, conflict: conflictCount, waived: waivedCount },
              claims: store.claims,
            },
            null,
            2,
          ),
          "utf-8",
        );
      } else {
        const mdLines = [
          `# Requirement Verification Matrix & Design History Dossier`,
          ``,
          `- **Generated:** ${new Date().toISOString()}`,
          `- **Variant:** ${args.variant ?? "All"}`,
          `- **Summary:** ${store.claims.length} total · ${passCount} pass · ${conflictCount} conflict · ${waivedCount} waived`,
          ``,
          `| Claim ID | Statement | Source (SHA-256) | Target Symbol | Status | Governance / Waiver |`,
          `| :--- | :--- | :--- | :--- | :---: | :--- |`,
        ];
        for (const c of store.claims) {
          const gov = c.humanOverride?.waived
            ? `Waived: ${c.humanOverride.waiverReason ?? "justified"}${c.humanOverride.editedBy ? ` (${c.humanOverride.editedBy})` : ""}`
            : (c.verification.conflictSummary ?? "Verified");
          mdLines.push(
            `| \`${c.id}\` | ${c.claim.statement} | \`${c.source.uri}\` (\`${c.source.sha256.slice(0, 8)}\`) | \`${c.target?.symbolUri ?? "ungrounded"}\` | **${c.verification.status.toUpperCase()}** | ${gov} |`,
          );
        }
        fs.writeFileSync(outPath, `${mdLines.join("\n")}\n`, "utf-8");
      }
      console.log(`✓ Verification dossier exported to ${args.dossier}`);
      return;
    }

    if (args.bundle) {
      const outPath = path.resolve(process.cwd(), args.bundle);
      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      const files: Record<string, { sha256: string; content: string }> = {};
      const relPaths = new Set<string>();
      for (const c of store.claims) {
        relPaths.add(c.source.uri);
        if (c.target) {
          const p = (c.target.symbolUri.split("#")[0] ?? "").replace(/^[a-z0-9_-]+:\/\//i, "");
          if (p) relPaths.add(p);
        }
      }
      for (const rel of relPaths) {
        const abs = path.resolve(process.cwd(), rel);
        if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
          const raw = fs.readFileSync(abs);
          files[rel] = {
            sha256: crypto.createHash("sha256").update(raw).digest("hex"),
            content: raw.toString("utf-8"),
          };
        }
      }
      const bundle = {
        format: "modelscript-digital-thread-bundle/v1",
        createdAt: new Date().toISOString(),
        claimStore: store,
        files,
      };
      fs.writeFileSync(outPath, `${JSON.stringify(bundle, null, 2)}\n`, "utf-8");
      console.log(`✓ Portable Digital Thread bundle exported to ${args.bundle} (${Object.keys(files).length} files)`);
      return;
    }

    if (args.budgets) {
      const budgetRows = store.claims
        .filter((rec) => typeof rec.claim.value === "number")
        .map((rec) => {
          const limit = rec.claim.value as number;
          const actual = typeof rec.verification.observedValue === "number" ? rec.verification.observedValue : null;
          const marginPct =
            actual !== null && limit !== 0 ? Number((((limit - actual) / Math.abs(limit)) * 100).toFixed(1)) : null;
          return {
            claimId: rec.id,
            parameter: rec.target?.symbolName ?? rec.claim.subjectHint,
            target: rec.target?.symbolUri ?? "ungrounded",
            allocated: `${rec.claim.operator ?? ""} ${limit}${rec.claim.unit ? ` ${rec.claim.unit}` : ""}`.trim(),
            actual:
              actual !== null
                ? `${actual}${rec.verification.observedUnit ? ` ${rec.verification.observedUnit}` : ""}`
                : "—",
            marginPct,
            status: rec.verification.status,
            source: rec.source.uri,
          };
        });
      if (args.json) {
        console.log(JSON.stringify({ store: args.store, variant: args.variant ?? null, budgets: budgetRows }, null, 2));
      } else {
        console.log(`\nSystems Budget Rollup${args.variant ? ` (Variant: ${args.variant})` : ""}`);
        for (const r of budgetRows) {
          const marginStr = r.marginPct !== null ? `${r.marginPct >= 0 ? "+" : ""}${r.marginPct}%` : "n/a";
          console.log(
            `  [${r.status.toUpperCase()}] ${r.parameter.padEnd(14)} allocated=${r.allocated.padEnd(16)} actual=${r.actual.padEnd(12)} margin=${marginStr}`,
          );
        }
        console.log();
      }
      return;
    }

    if (args.impact) {
      const needle = args.impact.replace(/\\/g, "/").toLowerCase();
      const impacted = store.claims.filter((rec) => {
        const src = rec.source.uri.replace(/\\/g, "/").toLowerCase();
        const tgt = (rec.target?.symbolUri ?? "").replace(/\\/g, "/").toLowerCase();
        return src.includes(needle) || tgt.includes(needle);
      });
      const affectedSources = Array.from(new Set(impacted.map((c) => c.source.uri)));
      const affectedTargets = Array.from(new Set(impacted.map((c) => c.target?.symbolUri).filter(Boolean)));
      const workspaceDir = path.resolve(process.cwd(), args.workspace ?? ".");
      const eeFiles = collectEeWorkspaceFiles(workspaceDir);
      const eeImpact =
        eeFiles.length > 0
          ? computeCorrespondenceImpact(
              await evaluateFilesWithLanguageIndexers(eeFiles, { variant: args.variant }),
              args.impact,
            )
          : undefined;
      if (args.json) {
        console.log(
          JSON.stringify(
            {
              impactQuery: args.impact,
              impactedClaimCount: impacted.length,
              affectedSources,
              affectedTargets,
              claims: impacted,
              ...(eeImpact ? { eeImpact } : {}),
            },
            null,
            2,
          ),
        );
      } else {
        console.log(`\nBlast-Radius Impact Analysis for '${args.impact}'`);
        console.log(`  Impacted claims:   ${impacted.length}`);
        console.log(`  Upstream specs:    ${affectedSources.join(", ") || "none"}`);
        console.log(`  Downstream models: ${affectedTargets.join(", ") || "none"}`);
        if (eeImpact && eeImpact.impactedNodes.length > 0) {
          console.log(
            `  Impacted E/E hops: ${eeImpact.impactedNodes.length} (${eeImpact.impactedLanguages.join(", ")})`,
          );
          console.log(`  Impacted E/E files:${eeImpact.impactedFiles.join(", ")}`);
        }
        console.log();
      }
      return;
    }

    const counts = {
      pass: 0,
      conflict: 0,
      stale: 0,
      ungrounded: 0,
      waived: 0,
    };
    for (const rec of store.claims) {
      counts[rec.verification.status]++;
    }

    if (args.json) {
      console.log(JSON.stringify({ store: args.store, counts, claims: store.claims }, null, 2));
    } else if (args.mermaid) {
      console.log(renderMermaidGraph(store));
    } else {
      console.log(`\nDigital Thread Audit (${args.store})`);
      const bySource = new Map<string, ClaimRecord[]>();
      for (const rec of store.claims) {
        const list = bySource.get(rec.source.uri) ?? [];
        list.push(rec);
        bySource.set(rec.source.uri, list);
      }
      const sources = Array.from(bySource.entries());
      sources.forEach(([srcUri, list], sIdx) => {
        const isLastSrc = sIdx === sources.length - 1;
        const branch = isLastSrc ? "└─" : "├─";
        const pad = isLastSrc ? "   " : "│  ";
        const freshness = sourceFreshness.get(srcUri) ?? "fresh";
        const sha = list[0]?.source.sha256.slice(0, 8) ?? "";
        console.log(`${branch} ${srcUri} (sha256:${sha} · ${freshness})`);
        list.forEach((rec, cIdx) => {
          const cBranch = cIdx === list.length - 1 ? "└─" : "├─";
          const loc =
            rec.anchor.page !== undefined
              ? `p.${rec.anchor.page}`
              : rec.anchor.lineRange
                ? `L${rec.anchor.lineRange[0]}`
                : "doc";
          const tgt = rec.target ? rec.target.symbolUri : "ungrounded";
          console.log(
            `${pad}${cBranch} ${loc}  ${rec.claim.statement}  ──▶  ${tgt}  [${rec.verification.status.toUpperCase()}]`,
          );
        });
      });
      console.log(
        `\nSummary: ${counts.pass} pass · ${counts.conflict} conflict · ${counts.stale} stale · ${counts.ungrounded} ungrounded · ${counts.waived} waived\n`,
      );
    }

    if (args.strict && (counts.conflict > 0 || counts.stale > 0 || counts.ungrounded > 0)) {
      process.exitCode = 1;
    }
  },
};
