// SPDX-License-Identifier: AGPL-3.0-or-later

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  calibrateManufacturingOverlay,
  compileProcessPlanArtifacts,
  createReferenceTi64BracketPlan,
  createWorkpieceState,
  executeProcessPlan,
  executeUmp,
  exportProcessPlanToSsdXml,
  isWorkpieceInSpec,
  optimizeUmpParameters,
  REFERENCE_MATERIALS,
  REFERENCE_PROCESS_PLAN,
  REFERENCE_TOOLS,
  REFERENCE_UMPS,
  runProcessPlanUq,
  runShadowTwinSync,
  validateUmpBinding,
  verifyProcessPlanSafety,
  type ProcessPlanDefinition,
  type WorkpieceState,
} from "@modelscript/manufacturing";
import type { ManufacturingFidelity, ModelScriptManifest } from "@modelscript/runtime";
import { z } from "zod";
import { withSandbox } from "../sandbox.js";
import type { ServerContext } from "../types.js";
import { getErrorMessage } from "./shared.js";

export type UmpRegistryFetchLike = (url: string) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

let testUmpRegistryFetch: UmpRegistryFetchLike | undefined;

/**
 * Allows unit tests to inject a mock {@link UmpRegistryFetchLike} HTTP transport
 * for `mfg_search_catalog` live Hub registry queries. Pass `undefined` to restore `globalThis.fetch`.
 */
export function setUmpRegistryFetchForTests(fn: UmpRegistryFetchLike | undefined): void {
  testUmpRegistryFetch = fn;
}

function allReferenceManifests(): ModelScriptManifest[] {
  return [
    ...Object.values(REFERENCE_UMPS),
    ...Object.values(REFERENCE_MATERIALS),
    ...Object.values(REFERENCE_TOOLS),
    ...Object.values(REFERENCE_PROCESS_PLAN),
  ];
}

function resolveCatalogManifest(refOrManifest: unknown): ModelScriptManifest {
  if (typeof refOrManifest === "object" && refOrManifest !== null && !Array.isArray(refOrManifest)) {
    return refOrManifest as ModelScriptManifest;
  }
  if (typeof refOrManifest === "string") {
    const needle = refOrManifest.trim().toLowerCase();
    const byName = allReferenceManifests().find((m) => m.name.toLowerCase() === needle);
    if (byName) return byName;

    const entries: Array<[string, ModelScriptManifest]> = [
      ...Object.entries(REFERENCE_UMPS),
      ...Object.entries(REFERENCE_MATERIALS),
      ...Object.entries(REFERENCE_TOOLS),
      ...Object.entries(REFERENCE_PROCESS_PLAN),
    ];
    const byKey = entries.find(([key]) => key.toLowerCase() === needle);
    if (byKey) return byKey[1];
  }
  throw new Error(`Unknown manufacturing manifest reference '${String(refOrManifest)}'.`);
}

function defaultBracketWorkpiece(): WorkpieceState {
  return createWorkpieceState({
    id: "wp-mcp-ti64-1",
    partNumber: "BRK-200",
    revision: "B",
    geometry: {
      format: "step",
      uri: "cad://ti64_bracket_nominal.step",
      volumeMm3: 44500,
      massKg: 0.197,
    },
    materialState: {
      materialPackage: REFERENCE_MATERIALS.ti6Al4V.name,
      alloyOrGrade: "Ti-6Al-4V",
      temperatureK: 293.15,
    },
    features: [
      {
        featureId: "bore_main",
        qifCharacteristicId: "QIF-201",
        nominalMm: 16.0,
        tolerancePlusMm: 0.025,
        toleranceMinusMm: 0.025,
        predictedValueMm: 16.2,
      },
    ],
  });
}

/**
 * Registers Unit Manufacturing Process (UMP) discovery, validation, simulation,
 * Pareto optimization/UQ, codegen, and twin calibration MCP tools.
 */
export function registerUmpTools(server: McpServer, _ctx: ServerContext): void {
  server.tool(
    "mfg_search_catalog",
    "Searches available UMP, material, tool, and process-plan packages by kind, keyword, trait, material compatibility, tolerance, target, or certification.",
    {
      kind: z.enum(["ump", "material", "tool", "process-plan"]).optional().describe("Manufacturing package archetype"),
      query: z.string().optional().describe("Keyword substring matching name or description"),
      trait: z.string().optional().describe("Required provided trait"),
      material: z.string().optional().describe("Qualified material compatibility substring"),
      maxToleranceMm: z.number().positive().optional().describe("Maximum achievable tolerance (mm)"),
      target: z
        .enum(["gcode", "step-nc", "plcopen", "urdf", "ros2", "qif", "aasx"])
        .optional()
        .describe("Supported execution target"),
      qualified: z.boolean().optional().describe("Require certified/qualified packages only"),
      apiUrl: z
        .string()
        .optional()
        .describe("Optional ModelScript Hub API base URL to query live registry instead of built-in reference catalog"),
    },
    withSandbox("mfg_search_catalog", async (args) => {
      try {
        if (args.apiUrl) {
          const params = new URLSearchParams();
          if (args.kind) params.set("mfgKind", args.kind);
          if (args.query) params.set("q", args.query);
          if (args.trait) params.set("trait", args.trait);
          if (args.material) params.set("material", args.material);
          if (args.maxToleranceMm !== undefined) params.set("maxToleranceMm", String(args.maxToleranceMm));
          if (args.target) params.set("target", args.target);
          if (args.qualified) params.set("qualified", "true");
          const baseUrl = args.apiUrl.replace(/\/+$/, "");
          const qs = params.toString();
          const url = qs ? `${baseUrl}/api/v1/packages?${qs}` : `${baseUrl}/api/v1/packages`;
          const fetchFn: UmpRegistryFetchLike = testUmpRegistryFetch ?? (globalThis.fetch as UmpRegistryFetchLike);
          const res = await fetchFn(url);
          if (!res.ok) {
            throw new Error(`Hub registry search failed (${res.status}) from ${url}`);
          }
          const data = (await res.json()) as { packages?: unknown[]; total?: number };
          const packages = Array.isArray(data.packages) ? data.packages : [];
          const total = typeof data.total === "number" ? data.total : packages.length;
          return {
            content: [
              {
                type: "text" as const,
                text: JSON.stringify(
                  {
                    source: "registry",
                    total,
                    packages,
                  },
                  null,
                  2,
                ),
              },
            ],
          };
        }

        const matches = allReferenceManifests().filter((pkg) => {
          const mfg = pkg.manufacturing;
          if (!mfg) return false;
          if (args.kind && mfg.kind !== args.kind) return false;
          if (args.query) {
            const hay = `${pkg.name} ${pkg.description ?? ""}`.toLowerCase();
            if (!hay.includes(args.query.toLowerCase())) return false;
          }
          if (args.trait) {
            const needle = args.trait.toLowerCase();
            if (!(mfg.provides ?? []).some((t) => t.toLowerCase().includes(needle))) return false;
          }
          if (args.material) {
            const needle = args.material.toLowerCase();
            const quals = mfg.envelope?.qualifiedMaterials ?? [];
            const nameMatch = mfg.kind === "material" && pkg.name.toLowerCase().includes(needle);
            if (!nameMatch && !quals.some((q) => q.toLowerCase().includes(needle))) return false;
          }
          if (args.maxToleranceMm !== undefined) {
            if (mfg.envelope?.toleranceMinMm === undefined || mfg.envelope.toleranceMinMm > args.maxToleranceMm) {
              return false;
            }
          }
          if (args.target && !(mfg.targets ?? []).includes(args.target)) return false;
          if (args.qualified && mfg.qualification?.certified !== true) return false;
          return true;
        });

        return {
          content: [
            {
              type: "text" as const,
              text: JSON.stringify(
                {
                  total: matches.length,
                  packages: matches.map((m) => ({
                    name: m.name,
                    version: m.version,
                    description: m.description,
                    manufacturing: m.manufacturing,
                  })),
                },
                null,
                2,
              ),
            },
          ],
        };
      } catch (err: unknown) {
        return {
          content: [{ type: "text" as const, text: `mfg_search_catalog error: ${getErrorMessage(err)}` }],
          isError: true,
        };
      }
    }),
  );

  server.tool(
    "mfg_validate_binding",
    "Validates a (UMP, material, tool) binding across required traits, capability envelopes, qualified materials, and ASTM E3012 / IOF SHACL shapes.",
    {
      ump: z
        .union([z.string(), z.record(z.string(), z.unknown())])
        .describe("UMP reference name/key or manifest object"),
      materials: z
        .record(z.string(), z.union([z.string(), z.record(z.string(), z.unknown())]))
        .describe("Map of required slot name to material reference or manifest"),
      tools: z
        .record(z.string(), z.union([z.string(), z.record(z.string(), z.unknown())]))
        .describe("Map of required slot name to tool/machine reference or manifest"),
    },
    withSandbox("mfg_validate_binding", async (args) => {
      try {
        const ump = resolveCatalogManifest(args.ump);
        const materials: Record<string, ModelScriptManifest> = {};
        for (const [slot, val] of Object.entries(args.materials)) {
          materials[slot] = resolveCatalogManifest(val);
        }
        const tools: Record<string, ModelScriptManifest> = {};
        for (const [slot, val] of Object.entries(args.tools)) {
          tools[slot] = resolveCatalogManifest(val);
        }

        const report = validateUmpBinding({ ump, materials, tools });
        return {
          content: [{ type: "text" as const, text: JSON.stringify(report, null, 2) }],
        };
      } catch (err: unknown) {
        return {
          content: [{ type: "text" as const, text: `mfg_validate_binding error: ${getErrorMessage(err)}` }],
          isError: true,
        };
      }
    }),
  );

  server.tool(
    "mfg_simulate_plan",
    "Executes a multi-step Unit Manufacturing Process plan at selectable fidelity (L0-dae, L1-cosim, L2-continuum, L3-surrogate), with optional safety verification and SSP .ssd export.",
    {
      plan: z
        .union([z.literal("reference"), z.record(z.string(), z.unknown())])
        .optional()
        .describe("ProcessPlanDefinition object or 'reference' for the 4-stage Ti-6Al-4V bracket plan"),
      fidelity: z
        .enum(["L0-dae", "L1-cosim", "L2-continuum", "L3-surrogate"])
        .optional()
        .describe("Simulation fidelity level (default: L0-dae)"),
      verify: z.boolean().optional().describe("Run formal safety & quality invariant checks (default: true)"),
      includeSsdXml: z.boolean().optional().describe("Include SSP 1.0 SystemStructureDescription XML (default: false)"),
    },
    withSandbox("mfg_simulate_plan", async (args) => {
      try {
        const fidelity: ManufacturingFidelity = args.fidelity ?? "L0-dae";
        const plan: ProcessPlanDefinition =
          !args.plan || args.plan === "reference"
            ? createReferenceTi64BracketPlan(fidelity)
            : (args.plan as unknown as ProcessPlanDefinition);
        const wp0 = defaultBracketWorkpiece();
        const sim = executeProcessPlan(plan, wp0, { defaultFidelity: fidelity });
        const verification =
          args.verify !== false ? verifyProcessPlanSafety(plan, wp0, undefined, { fidelity }) : undefined;
        const ssdXml = args.includeSsdXml ? exportProcessPlanToSsdXml(plan) : undefined;

        return {
          content: [
            {
              type: "text" as const,
              text: JSON.stringify(
                {
                  valid: sim.valid,
                  errors: sim.errors,
                  inSpec: isWorkpieceInSpec(sim.finalWorkpiece),
                  reworkCount: sim.reworkCount,
                  kpis: sim.finalWorkpiece.kpis,
                  materialState: sim.finalWorkpiece.materialState,
                  waste: sim.totalWaste,
                  genealogySteps: sim.finalWorkpiece.genealogy.length,
                  ...(verification ? { verification } : {}),
                  ...(ssdXml ? { ssdXml } : {}),
                },
                null,
                2,
              ),
            },
          ],
        };
      } catch (err: unknown) {
        return {
          content: [{ type: "text" as const, text: `mfg_simulate_plan error: ${getErrorMessage(err)}` }],
          isError: true,
        };
      }
    }),
  );

  server.tool(
    "mfg_optimize_and_uq",
    "Runs Pareto parameter optimization for CNC milling and/or seeded Monte Carlo UQ (yield, Cp/Cpk) across the 4-stage bracket process plan.",
    {
      mode: z.enum(["optimize", "uq", "both"]).optional().describe("Analysis mode (default: both)"),
      fidelity: z.enum(["L0-dae", "L1-cosim", "L2-continuum", "L3-surrogate"]).optional(),
      samples: z.number().int().min(2).max(500).optional().describe("Monte Carlo sample count (default: 25)"),
      seed: z.number().int().optional().describe("Deterministic PRNG seed (default: 42)"),
    },
    withSandbox("mfg_optimize_and_uq", async (args) => {
      try {
        const mode = args.mode ?? "both";
        const fidelity: ManufacturingFidelity = args.fidelity ?? "L0-dae";
        const wp0 = defaultBracketWorkpiece();

        const optimization =
          mode === "optimize" || mode === "both"
            ? optimizeUmpParameters({
                binding: {
                  ump: REFERENCE_UMPS.cnc3AxisMilling,
                  materials: { workpieceMaterial: REFERENCE_MATERIALS.ti6Al4V },
                  tools: { machineTool: REFERENCE_TOOLS.haasVf2Carbide10mm },
                },
                workpiece: wp0,
                fidelity,
                bounds: [
                  { name: "spindleRpm", min: 3500, max: 7000, steps: 4 },
                  { name: "feedMmMin", min: 400, max: 850, steps: 4 },
                ],
                objectives: ["cycleTimeSec", "energyKwh", "surfaceRoughnessRaUm"],
              })
            : undefined;

        const uq =
          mode === "uq" || mode === "both"
            ? runProcessPlanUq(createReferenceTi64BracketPlan(fidelity), wp0, {
                samples: args.samples ?? 25,
                seed: args.seed ?? 42,
                fidelity,
                distributions: [
                  { nodeId: "op-10-lpbf", parameter: "laserPowerW", mean: 280, std: 8, min: 240, max: 320 },
                ],
              })
            : undefined;

        return {
          content: [
            {
              type: "text" as const,
              text: JSON.stringify(
                {
                  ...(optimization
                    ? {
                        optimization: {
                          evaluatedCount: optimization.evaluatedCount,
                          paretoFrontCount: optimization.paretoFront.length,
                          bestByObjective: optimization.bestByObjective,
                        },
                      }
                    : {}),
                  ...(uq ? { uq } : {}),
                },
                null,
                2,
              ),
            },
          ],
        };
      } catch (err: unknown) {
        return {
          content: [{ type: "text" as const, text: `mfg_optimize_and_uq error: ${getErrorMessage(err)}` }],
          isError: true,
        };
      }
    }),
  );

  server.tool(
    "mfg_compile_artifacts",
    "Compiles a Process Plan into shop-floor execution artifacts (gcode, plcopen, ros2, qif, aasx) and optionally calibrates a drift overlay from simulated live telemetry.",
    {
      targets: z
        .array(z.enum(["gcode", "plcopen", "ros2", "qif", "aasx"]))
        .optional()
        .describe("Target artifacts to emit (default: all 5)"),
      fidelity: z.enum(["L0-dae", "L1-cosim", "L2-continuum", "L3-surrogate"]).optional(),
      driftScaleFactor: z
        .number()
        .positive()
        .optional()
        .describe("Optional simulated power/force drift multiplier (e.g. 1.25) to run shadow twin & calibration"),
    },
    withSandbox("mfg_compile_artifacts", async (args) => {
      try {
        const fidelity: ManufacturingFidelity = args.fidelity ?? "L0-dae";
        const targets = args.targets ?? (["gcode", "plcopen", "ros2", "qif", "aasx"] as const);
        const plan = createReferenceTi64BracketPlan(fidelity);
        const wp0 = defaultBracketWorkpiece();
        const sim = executeProcessPlan(plan, wp0, { defaultFidelity: fidelity });
        const artifacts = compileProcessPlanArtifacts(plan, sim.finalWorkpiece, targets);

        let calibration: unknown;
        if (args.driftScaleFactor !== undefined) {
          const req = {
            stepId: "op-30-finish-cnc",
            binding: {
              ump: REFERENCE_UMPS.cnc3AxisMilling,
              materials: { workpieceMaterial: REFERENCE_MATERIALS.ti6Al4V },
              tools: { machineTool: REFERENCE_TOOLS.haasVf2Carbide10mm },
            },
            workpiece: wp0,
            fidelity,
            parameters: { spindleRpm: 4500, feedMmMin: 600 },
          };
          const pred = executeUmp(req);
          const scale = args.driftScaleFactor;
          const live = pred.telemetry.map((t) => ({
            timeSec: t.timeSec,
            powerKw: Number((t.powerKw * scale).toFixed(4)),
            ...(t.cuttingForceN !== undefined ? { cuttingForceN: Number((t.cuttingForceN * scale).toFixed(2)) } : {}),
            temperatureK: t.temperatureK,
          }));
          const twinReport = runShadowTwinSync(req, live, { fidelity });
          calibration = calibrateManufacturingOverlay({
            baseManifest: REFERENCE_MATERIALS.ti6Al4V,
            overlayPackageName: "@myshop/ti-6al-4v-calibrated",
            overlayVersion: "0.1.0-cal.1",
            twinReport,
            workpiece: sim.finalWorkpiece,
          });
        }

        return {
          content: [
            {
              type: "text" as const,
              text: JSON.stringify(
                {
                  artifacts,
                  ...(calibration ? { calibration } : {}),
                },
                null,
                2,
              ),
            },
          ],
        };
      } catch (err: unknown) {
        return {
          content: [{ type: "text" as const, text: `mfg_compile_artifacts error: ${getErrorMessage(err)}` }],
          isError: true,
        };
      }
    }),
  );
}
