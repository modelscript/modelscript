// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * MCP verification, exact-rational evaluation, and KerML/SysML query tools:
 * - `sysml2_eval`: Evaluate bound SysML v2 / KerML features with exact rational arithmetic and SI units
 * - `sysml2_verify`: Run 3-valued formal constraint & satisfy verification (`--ranges`, `--solve`)
 * - `sysml2_query`: Evaluate KerML/SysML v2 model query expressions (`ownedFeature`, `all`, `select`, `istype`)
 */

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { RationalFormatMode } from "@modelscript/runtime";
import {
  SysML2ModelEvaluator,
  createSysML2QueryEngine,
  createSysML2WorkspaceIndex,
  formatPropagatedDomain,
  formatSysML2Value,
  loadEmbeddedKerMLStdlib,
  verifyModelConstraints,
} from "@modelscript/sysml2";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { withSandbox } from "./sandbox.js";
import { resolveWorkspacePath } from "./tools/shared.js";
import type { ServerContext } from "./types.js";

const NUMBER_FORMAT_VALUES = ["exact", "decimal", "approx", "mixed", "parens", "overline", "unicode"] as const;
const NumberFormatSchema = z.enum(NUMBER_FORMAT_VALUES).optional();

type DslWasmParserBundle = Awaited<ReturnType<(typeof import("@modelscript/dsl"))["createWasmParser"]>>;
let cachedSysmlWasmBundle: DslWasmParserBundle | null = null;

async function getSysmlWasmBundle(): Promise<DslWasmParserBundle> {
  if (cachedSysmlWasmBundle) return cachedSysmlWasmBundle;
  const { createWasmParser } = await import("@modelscript/dsl");
  const req = createRequire(import.meta.url);
  let wasmPath: string;
  try {
    wasmPath = req.resolve("@modelscript/sysml2/parser.tables.bin");
  } catch {
    const currentDir = path.dirname(fileURLToPath(import.meta.url));
    const fallbackPath = path.resolve(currentDir, "../../languages/sysml2/dist/parser.tables.bin");
    const candidates = [fallbackPath, path.resolve(currentDir, "../../../languages/sysml2/dist/parser.tables.bin")];
    wasmPath = candidates.find((p) => fs.existsSync(p)) ?? fallbackPath;
  }
  cachedSysmlWasmBundle = await createWasmParser(wasmPath);
  return cachedSysmlWasmBundle;
}

interface SysMLAstNodeLike {
  descendantForIndex?(start: number, end: number): SysMLAstNodeLike | null;
}

async function buildSysmlQueryDb(opts: { files?: string[] | undefined; source?: string | undefined }) {
  const files = opts.files ?? [];
  const source = opts.source;
  if (files.length === 0 && (!source || source.trim().length === 0)) {
    return { error: "Either 'files' or 'source' must be provided." } as const;
  }

  const { parser } = await getSysmlWasmBundle();
  const ws = createSysML2WorkspaceIndex();
  loadEmbeddedKerMLStdlib(ws, parser as unknown as Parameters<typeof loadEmbeddedKerMLStdlib>[1]);

  const sourceTexts = new Map<string, string>();
  const astMap = new Map<string, SysMLAstNodeLike>();

  for (const rawFile of files) {
    const safePath = resolveWorkspacePath(rawFile);
    if (!fs.existsSync(safePath)) {
      return { error: `File not found: '${rawFile}'.` } as const;
    }
    const text = fs.readFileSync(safePath, "utf-8");
    const uri = `file://${safePath}`;
    sourceTexts.set(uri, text);
    const tree = parser.parse(text);
    const ast = tree ? (tree.rootNode as unknown as SysMLAstNodeLike) : null;
    if (ast) astMap.set(uri, ast);
    ws.register(uri, () => ast as unknown as ReturnType<NonNullable<Parameters<typeof ws.register>[1]>>, text);
  }

  if (typeof source === "string" && source.trim().length > 0) {
    const inlineUri = "file:///mcp/inline-verify.sysml";
    sourceTexts.set(inlineUri, source);
    const tree = parser.parse(source);
    const ast = tree ? (tree.rootNode as unknown as SysMLAstNodeLike) : null;
    if (ast) astMap.set(inlineUri, ast);
    ws.register(inlineUri, () => ast as unknown as ReturnType<NonNullable<Parameters<typeof ws.register>[1]>>, source);
  }

  const unified = await ws.getIndexAsync();
  const qe = createSysML2QueryEngine(unified, {
    getText: (startOffset: number, endOffset: number, entry?: { resourceId?: string | undefined }) => {
      if (!entry?.resourceId) return null;
      const txt = sourceTexts.get(entry.resourceId);
      return txt ? txt.slice(startOffset, endOffset) : null;
    },
    getNode: (startOffset: number, endOffset: number, entry?: { resourceId?: string | undefined }) => {
      if (!entry?.resourceId) return null;
      const ast = astMap.get(entry.resourceId);
      if (!ast?.descendantForIndex) return null;
      return ast.descendantForIndex(startOffset, Math.max(startOffset, endOffset - 1)) as ReturnType<
        NonNullable<Parameters<typeof createSysML2QueryEngine>[1]>["getNode"]
      >;
    },
  });

  return { qdb: qe.toQueryDB() } as const;
}

function errorResult(message: string) {
  return {
    isError: true,
    content: [{ type: "text" as const, text: message }],
  };
}

export function registerSysmlVerificationTools(server: McpServer, _ctx?: ServerContext): void {
  server.tool(
    "sysml2_eval",
    "Evaluate bound SysML v2 / KerML feature values with exact BigInt rational arithmetic, ISQ/SI units, and dependency provenance.",
    {
      files: z.array(z.string()).optional().describe("Workspace .sysml / .kerml file paths"),
      source: z.string().optional().describe("Optional inline SysML v2 / KerML source code"),
      targets: z.array(z.string()).optional().describe("Optional qualified feature names to evaluate"),
      numberFormat: NumberFormatSchema.describe("Rational number display format (default: exact)"),
    },
    withSandbox("sysml2_eval", async ({ files, source, targets, numberFormat }) => {
      const built = await buildSysmlQueryDb({ files, source });
      if ("error" in built) return errorResult(built.error);

      const style: RationalFormatMode = numberFormat ?? "exact";
      const evaluator = new SysML2ModelEvaluator(built.qdb);
      const fmtOpts = { style };

      if (targets && targets.length > 0) {
        const results = targets.map((fqn) => {
          const sym = evaluator.resolveQualified(fqn);
          if (!sym) {
            return {
              name: fqn,
              kind: "undecided",
              value: `<unresolved: ${fqn}>`,
              dependencies: [],
              hiddenDefaultFailures: [],
            };
          }
          const parentSym = sym.parentId !== null ? built.qdb.symbol(sym.parentId) : undefined;
          const stack =
            parentSym && parentSym.ruleName !== "Package" && parentSym.ruleName !== "LibraryPackage" ? [parentSym] : [];
          const rep = evaluator.evaluateFeatureReport(sym, evaluator.createContext(stack));
          return {
            name: fqn,
            kind: rep.value.kind,
            value: formatSysML2Value(rep.value, fmtOpts),
            dependencies: rep.dependencies,
            hiddenDefaultFailures: rep.hiddenDefaultFailures,
          };
        });
        return {
          content: [{ type: "text" as const, text: JSON.stringify({ count: results.length, results }, null, 2) }],
        };
      }

      const all = evaluator.evaluateAllFeatures().map((entry) => ({
        name: entry.fqn,
        kind: entry.value.kind,
        value: formatSysML2Value(entry.value, fmtOpts),
      }));
      return {
        content: [{ type: "text" as const, text: JSON.stringify({ count: all.length, results: all }, null, 2) }],
      };
    }),
  );

  server.tool(
    "sysml2_verify",
    "Run 3-valued SysML v2 constraint and satisfy claim verification with optional interval propagation (--ranges) and residual SMT/Gomory solving (--solve).",
    {
      files: z.array(z.string()).optional().describe("Workspace .sysml / .kerml file paths"),
      source: z.string().optional().describe("Optional inline SysML v2 / KerML source code"),
      ranges: z
        .boolean()
        .optional()
        .describe("Enable exact-rational/integer/bool/enum interval propagation (default: true)"),
      solve: z
        .boolean()
        .optional()
        .describe("Enable residual SMT / exact LRA+LIA Gomory / Enum solving (default: true)"),
      valueUnits: z
        .enum(["si", "as-written"])
        .optional()
        .describe("Unit display mode for ranges & witnesses (default: si)"),
      numberFormat: NumberFormatSchema.describe("Rational number display format (default: exact)"),
      backend: z.enum(["in-process", "z3"]).optional().describe("Solver backend (default: in-process)"),
    },
    withSandbox(
      "sysml2_verify",
      async ({
        files,
        source,
        ranges = true,
        solve = true,
        valueUnits = "si",
        numberFormat,
        backend = "in-process",
      }) => {
        const built = await buildSysmlQueryDb({ files, source });
        if ("error" in built) return errorResult(built.error);

        const style: RationalFormatMode = numberFormat ?? "exact";
        const fmtOpts = { style };
        const report = await verifyModelConstraints(built.qdb, {
          ranges,
          solve,
          valueUnits,
          backend,
        });

        const constraints = report.constraints.map((c) => {
          let solveOut: Record<string, unknown> | undefined;
          if (c.solve) {
            if (c.solve.status === "satisfiable") {
              const witness: Record<string, string> = {};
              for (const [k, v] of Object.entries(c.solve.witness)) {
                witness[k] = formatSysML2Value(v, fmtOpts);
              }
              solveOut = { status: "satisfiable", witness };
            } else {
              solveOut = { ...c.solve };
            }
          }
          return {
            ...c,
            ...(solveOut ? { solve: solveOut } : {}),
          };
        });

        const narrowedRanges: Record<string, string> = {};
        for (const [k, dom] of report.narrowedRanges.entries()) {
          narrowedRanges[k] = formatPropagatedDomain(dom, style);
        }

        const payload = {
          satisfiedCount: report.satisfiedCount,
          violatedCount: report.violatedCount,
          undecidedCount: report.undecidedCount,
          constraints,
          claims: report.claims,
          narrowedRanges,
        };
        return {
          content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }],
        };
      },
    ),
  );

  server.tool(
    "sysml2_query",
    "Evaluate a KerML/SysML v2 model query expression (e.g. 'ownedFeature(Pkg::Vehicle)->select { in p; p istype Pkg::Wheel }').",
    {
      expr: z.string().min(1).describe("KerML / SysML v2 query expression"),
      files: z.array(z.string()).optional().describe("Workspace .sysml / .kerml file paths"),
      source: z.string().optional().describe("Optional inline SysML v2 / KerML source code"),
      numberFormat: NumberFormatSchema.describe("Rational number display format (default: exact)"),
    },
    withSandbox("sysml2_query", async ({ expr, files, source, numberFormat }) => {
      const built = await buildSysmlQueryDb({ files, source });
      if ("error" in built) return errorResult(built.error);

      const style: RationalFormatMode = numberFormat ?? "exact";
      const evaluator = new SysML2ModelEvaluator(built.qdb);
      const rep = evaluator.evaluateExpressionReport(expr);
      const payload = {
        expression: expr,
        kind: rep.value.kind,
        value: formatSysML2Value(rep.value, { style }),
        dependencies: rep.dependencies,
        hiddenDefaultFailures: rep.hiddenDefaultFailures,
      };
      return {
        content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }],
      };
    }),
  );
}
