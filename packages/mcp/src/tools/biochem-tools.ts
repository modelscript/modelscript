// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * MCP tools for biological and chemical engineering:
 *   1. `biochem_check_balance` — Elemental & charge mass-balance + stoichiometric nullspace analysis
 *   2. `biochem_pt_flash` — Isothermal Rachford-Rice PT flash (PR, SRK, NRTL, Wilson, ideal)
 *   3. `biochem_estimate_properties` — Joback group-contribution estimation (groups or SMILES)
 *   4. `biochem_run_dfba` — Fed-batch dynamic Flux Balance Analysis (dFBA)
 *   5. `biochem_validate_omex_petab` — COMBINE `.omex` manifest/bundle & PEtab problem validation
 *   6. `biochem_parse_dexpi_batch` — DEXPI / Proteus XML P&ID & ISA-88 BatchML recipe parsing
 */

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  createOmexBundle,
  parseBatchMlRecipe,
  parseDexpiPid,
  parseOmexManifestXml,
  parsePetabProblem,
  validateBatchRecipe,
  validateOmexBundle,
  validatePetabProblem,
} from "@modelscript/exchange";
import {
  analyzeStoichiometry,
  estimateJobackProperties,
  runDynamicFba,
  solvePTFlash,
  verifyNetworkBalances,
} from "@modelscript/simulate";
import { z } from "zod";
import type { ServerContext } from "../types.js";
import { jsonToolResult } from "./shared.js";

function errorResult(message: string) {
  return {
    content: [{ type: "text" as const, text: message }],
    isError: true,
  };
}

function buildStoichiometricMatrix(
  reactions: ReadonlyArray<{
    reactants: Readonly<Record<string, number>>;
    products: Readonly<Record<string, number>>;
  }>,
): { species: string[]; matrix: number[][] } {
  const speciesSet = new Set<string>();
  for (const rxn of reactions) {
    for (const s of Object.keys(rxn.reactants)) speciesSet.add(s);
    for (const s of Object.keys(rxn.products)) speciesSet.add(s);
  }
  const species = Array.from(speciesSet).sort();
  const matrix = species.map((sp) => reactions.map((rxn) => (rxn.products[sp] ?? 0) - (rxn.reactants[sp] ?? 0)));
  return { species, matrix };
}

/**
 * Registers the 6 biological and chemical engineering MCP tools on the provided MCP server.
 */
export function registerBioChemTools(server: McpServer, _ctx?: ServerContext): void {
  // ── 1. biochem_check_balance ─────────────────────────────────────────
  server.tool(
    "biochem_check_balance",
    "Verify atom-by-atom mass and charge balance across a chemical/biochemical reaction network and compute stoichiometric rank, conserved moieties, and steady-state flux modes.",
    {
      reactions: z
        .array(
          z.object({
            name: z.string().optional(),
            reactants: z.record(z.string(), z.number()),
            products: z.record(z.string(), z.number()),
          }),
        )
        .min(1)
        .describe("List of reactions with reactant and product stoichiometric coefficients"),
      formulas: z
        .record(z.string(), z.string())
        .optional()
        .describe("Optional mapping from species IDs to chemical formulas (e.g. {'glc': 'C6H12O6'})"),
      tolerance: z.number().positive().optional().describe("Imbalance numerical tolerance (default 1e-9)"),
      stoichiometricMatrix: z
        .array(z.array(z.number()))
        .optional()
        .describe("Optional explicit species-by-reactions matrix N; inferred from reactions if omitted"),
    },
    async ({ reactions, formulas, tolerance, stoichiometricMatrix }) => {
      try {
        const balance = verifyNetworkBalances(reactions, formulas, tolerance);
        const derived = stoichiometricMatrix
          ? { species: undefined as string[] | undefined, matrix: stoichiometricMatrix }
          : buildStoichiometricMatrix(reactions);
        const stoichiometry = analyzeStoichiometry(derived.matrix);
        return jsonToolResult({
          balance,
          species: derived.species,
          stoichiometry,
        });
      } catch (err: unknown) {
        return errorResult(`biochem_check_balance error: ${err instanceof Error ? err.message : String(err)}`);
      }
    },
  );

  // ── 2. biochem_pt_flash ──────────────────────────────────────────────
  server.tool(
    "biochem_pt_flash",
    "Solve isothermal Rachford-Rice PT vapor-liquid flash equilibrium using Peng-Robinson (PR), SRK, NRTL, Wilson, or ideal thermodynamic models.",
    {
      components: z
        .array(
          z.object({
            name: z.string().optional(),
            Tc: z.number().positive().optional(),
            Pc: z.number().positive().optional(),
            omega: z.number().optional(),
            antoine: z
              .object({
                A: z.number(),
                B: z.number(),
                C: z.number(),
                base: z.enum(["10", "e"]).optional(),
              })
              .optional(),
            Psat: z.number().positive().optional(),
          }),
        )
        .min(1),
      feedZ: z.array(z.number().nonnegative()).min(1).describe("Feed mole fractions"),
      T: z.number().positive().describe("Temperature in Kelvin [K]"),
      P: z.number().positive().describe("Pressure in Pascals [Pa]"),
      model: z.enum(["PR", "SRK", "NRTL", "Wilson", "ideal"]).optional(),
      kij: z.array(z.array(z.number())).optional(),
      tau: z.array(z.array(z.number())).optional(),
      alpha: z.array(z.array(z.number())).optional(),
      lambda: z.array(z.array(z.number())).optional(),
      molarVolumes: z.array(z.number().positive()).optional(),
      maxIterations: z.number().int().positive().optional(),
      tolerance: z.number().positive().optional(),
    },
    async ({ components, feedZ, T, P, model, kij, tau, alpha, lambda, molarVolumes, maxIterations, tolerance }) => {
      try {
        const res = solvePTFlash(components, feedZ, T, P, {
          model,
          kij,
          tau,
          alpha,
          lambda,
          molarVolumes,
          maxIterations,
          tolerance,
        });
        return jsonToolResult({
          vaporFraction: res.vaporFraction,
          phase: res.phase,
          converged: res.converged,
          iterations: res.iterations,
          x: Array.from(res.x),
          y: Array.from(res.y),
          K: Array.from(res.K),
        });
      } catch (err: unknown) {
        return errorResult(`biochem_pt_flash error: ${err instanceof Error ? err.message : String(err)}`);
      }
    },
  );

  // ── 3. biochem_estimate_properties ───────────────────────────────────
  server.tool(
    "biochem_estimate_properties",
    "Estimate normal boiling point (Tb), critical properties (Tc, Pc), acentric factor (omega), and ideal-gas Cp polynomial coefficients via Joback group contributions from a SMILES string or functional group counts.",
    {
      smiles: z.string().optional().describe("SMILES representation of the molecule (e.g. 'CCO' for ethanol)"),
      groups: z
        .record(z.string(), z.number().nonnegative())
        .optional()
        .describe("Explicit Joback functional group counts (e.g. {'-CH3': 1, '-CH2-': 1, '-OH(alcohol)': 1})"),
    },
    async ({ smiles, groups }) => {
      try {
        const input = smiles || groups;
        if (!input) {
          return errorResult("biochem_estimate_properties error: Provide either 'smiles' or 'groups'.");
        }
        const result = estimateJobackProperties(input);
        return jsonToolResult(result as unknown as Record<string, unknown>);
      } catch (err: unknown) {
        return errorResult(`biochem_estimate_properties error: ${err instanceof Error ? err.message : String(err)}`);
      }
    },
  );

  // ── 4. biochem_run_dfba ──────────────────────────────────────────────
  server.tool(
    "biochem_run_dfba",
    "Simulate fed-batch dynamic Flux Balance Analysis (dFBA) coupling metabolic LP optimization with bioreactor biomass, volume, and Michaelis-Menten substrate/product ODEs.",
    {
      stoichiometry: z.array(z.array(z.number())).min(1),
      lowerBounds: z.array(z.number()).min(1),
      upperBounds: z.array(z.number()).min(1),
      objective: z.array(z.number()).min(1),
      biomassFluxIndex: z.number().int().nonnegative(),
      initialBiomass: z.number().nonnegative(),
      initialVolume: z.number().positive().optional(),
      feedRate: z.number().nonnegative().optional(),
      metabolites: z.array(
        z.object({
          name: z.string(),
          exchangeFluxIndex: z.number().int().nonnegative(),
          initialConcentration: z.number().nonnegative(),
          feedConcentration: z.number().nonnegative().optional(),
          vmax: z.number().positive().optional(),
          km: z.number().nonnegative().optional(),
          isSubstrate: z.boolean().optional(),
        }),
      ),
      tEnd: z.number().nonnegative(),
      dt: z.number().positive(),
      maxFbaIterations: z.number().int().positive().optional(),
    },
    async (args) => {
      try {
        const result = runDynamicFba(args);
        return jsonToolResult(result as unknown as Record<string, unknown>);
      } catch (err: unknown) {
        return errorResult(`biochem_run_dfba error: ${err instanceof Error ? err.message : String(err)}`);
      }
    },
  );

  // ── 5. biochem_validate_omex_petab ───────────────────────────────────
  server.tool(
    "biochem_validate_omex_petab",
    "Parse and validate a COMBINE Archive (.omex) manifest/bundle or a PEtab parameter estimation problem.",
    {
      mode: z.enum(["omex", "petab"]),
      manifestXml: z.string().optional().describe("COMBINE manifest.xml contents (when mode='omex')"),
      entries: z
        .array(
          z.object({
            location: z.string(),
            format: z.string(),
            master: z.boolean().optional(),
            content: z.string().optional(),
          }),
        )
        .optional()
        .describe("Optional explicit OMEX bundle entries (when mode='omex')"),
      files: z
        .record(z.string(), z.string())
        .optional()
        .describe("Optional payload file map keyed by archive location (when mode='omex')"),
      yaml: z.string().optional().describe("Optional PEtab problem YAML (when mode='petab')"),
      parametersTsv: z.string().optional().describe("PEtab parameters TSV table (when mode='petab')"),
      conditionsTsv: z.string().optional().describe("PEtab conditions TSV table (when mode='petab')"),
      observablesTsv: z.string().optional().describe("PEtab observables TSV table (when mode='petab')"),
      measurementsTsv: z.string().optional().describe("PEtab measurements TSV table (when mode='petab')"),
    },
    async ({
      mode,
      manifestXml,
      entries,
      files,
      yaml,
      parametersTsv,
      conditionsTsv,
      observablesTsv,
      measurementsTsv,
    }) => {
      try {
        if (mode === "omex") {
          const parsedManifest = entries ? entries : manifestXml ? parseOmexManifestXml(manifestXml) : [];
          if (parsedManifest.length === 0 && !manifestXml) {
            return errorResult("biochem_validate_omex_petab error: mode='omex' requires 'manifestXml' or 'entries'.");
          }
          const bundle = createOmexBundle(
            parsedManifest.map((e) => {
              const entryContent = "content" in e && typeof e.content === "string" ? e.content : undefined;
              return {
                location: e.location,
                format: e.format,
                master: e.master,
                content: entryContent ?? files?.[e.location] ?? files?.[e.location.replace(/^\.\//, "")],
              };
            }),
          );
          if (manifestXml) {
            bundle.manifestXml = manifestXml;
            bundle.files["manifest.xml"] = manifestXml;
          }
          const validation = validateOmexBundle(bundle);
          return jsonToolResult({
            mode: "omex",
            entryCount: bundle.manifest.length,
            manifest: bundle.manifest,
            validation,
          });
        }

        if (!parametersTsv || !conditionsTsv || !observablesTsv || !measurementsTsv) {
          return errorResult(
            "biochem_validate_omex_petab error: mode='petab' requires parametersTsv, conditionsTsv, observablesTsv, and measurementsTsv.",
          );
        }
        const problem = parsePetabProblem({
          yaml,
          parametersTsv,
          conditionsTsv,
          observablesTsv,
          measurementsTsv,
        });
        const validation = validatePetabProblem(problem);
        return jsonToolResult({
          mode: "petab",
          counts: {
            parameters: problem.parameters.length,
            conditions: problem.conditions.length,
            observables: problem.observables.length,
            measurements: problem.measurements.length,
          },
          validation,
        });
      } catch (err: unknown) {
        return errorResult(`biochem_validate_omex_petab error: ${err instanceof Error ? err.message : String(err)}`);
      }
    },
  );

  // ── 6. biochem_parse_dexpi_batch ─────────────────────────────────────
  server.tool(
    "biochem_parse_dexpi_batch",
    "Parse DEXPI / Proteus XML P&ID models or parse and validate ISA-88 / BatchML Master Recipes.",
    {
      kind: z.enum(["dexpi", "batchml"]),
      xml: z.string().min(1).describe("DEXPI Proteus XML or ISA-88 BatchML XML document"),
      availableEquipmentClasses: z
        .array(z.string())
        .optional()
        .describe("Optional allowed equipment class IDs for BatchML validation"),
    },
    async ({ kind, xml, availableEquipmentClasses }) => {
      try {
        if (kind === "dexpi") {
          const model = parseDexpiPid(xml);
          return jsonToolResult({
            kind: "dexpi",
            model,
          });
        }
        const recipe = parseBatchMlRecipe(xml);
        const validation = validateBatchRecipe(recipe, {
          knownEquipmentClasses: availableEquipmentClasses,
        });
        return jsonToolResult({
          kind: "batchml",
          recipe,
          validation,
        });
      } catch (err: unknown) {
        return errorResult(`biochem_parse_dexpi_batch error: ${err instanceof Error ? err.message : String(err)}`);
      }
    },
  );
}
