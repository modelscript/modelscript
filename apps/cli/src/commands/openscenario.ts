// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * ModelScript CLI: OpenSCENARIO Subcommand.
 *
 * Provides headless CLI operations for ASAM OpenSCENARIO autonomous driving scenarios (.xosc, .osc):
 * - `msx openscenario inspect <file>`
 * - `msx openscenario lint <file>`
 * - `msx openscenario simulate <file>`
 * - `msx openscenario falsify <file>`
 * - `msx openscenario prove <file>`
 * - `msx openscenario to-dae <file>`
 * - `msx openscenario to-modelica <file>`
 */

import { type OpenDriveDocument, parseOpenDrive } from "@modelscript/opendrive";
import {
  falsifyScenario,
  lintOpenScenario,
  lowerOpenScenarioToDae,
  type OpenScenarioDocument,
  openScenarioToModelica,
  type ParameterDomain,
  parseOpenScenario,
  simulateScenario,
  verifyOddReachability,
} from "@modelscript/openscenario";
import fs from "node:fs";
import path from "node:path";
import type { CommandModule } from "yargs";
import { CliError } from "../util/cli-error.js";
import {
  hasErrorDiagnostics,
  resolveCliInputFiles,
  writeOrPreviewTextOutput,
} from "../util/language-command-helpers.js";

function parseParamDomainSpec(spec: string): ParameterDomain {
  const eqIdx = spec.indexOf("=");
  if (eqIdx <= 0) {
    throw new Error(`Invalid --param specification '${spec}'. Expected format: name=min:max`);
  }
  const name = spec.slice(0, eqIdx).trim();
  const rhs = spec.slice(eqIdx + 1).trim();
  const [min, max] = parseRangeSpec(rhs, `--param ${name}`);
  return { name, min, max };
}

function parseRangeSpec(spec: string, label: string): [number, number] {
  const parts = spec.split(":");
  if (parts.length === 1) {
    const val = Number(parts[0]);
    if (!Number.isFinite(val)) {
      throw new Error(`Invalid range '${spec}' for ${label}. Expected min:max`);
    }
    return [val, val];
  }
  if (parts.length !== 2) {
    throw new Error(`Invalid range '${spec}' for ${label}. Expected min:max`);
  }
  const lo = Number(parts[0]);
  const hi = Number(parts[1]);
  if (!Number.isFinite(lo) || !Number.isFinite(hi)) {
    throw new Error(`Invalid numeric bounds in '${spec}' for ${label}.`);
  }
  return lo <= hi ? [lo, hi] : [hi, lo];
}

function inferDefaultOddRanges(doc: OpenScenarioDocument): {
  egoSpeedRange: [number, number];
  initialGapRange: [number, number];
} {
  const entities = Array.from(doc.entities.values());
  const ego =
    entities.find((e) => e.isEgo || e.name.toLowerCase().includes("ego") || e.name.toLowerCase() === "host") ??
    entities[0];
  const egoSpeed = ego?.initialSpeed ?? 20.0;
  const egoX =
    ego?.initialPosition?.kind === "lane" && ego.initialPosition.lane
      ? ego.initialPosition.lane.s
      : ego?.initialPosition?.kind === "world" && ego.initialPosition.world
        ? ego.initialPosition.world.x
        : 0;

  let gap = 40.0;
  for (const ent of entities) {
    if (ent === ego) continue;
    const x =
      ent.initialPosition?.kind === "lane" && ent.initialPosition.lane
        ? ent.initialPosition.lane.s
        : ent.initialPosition?.kind === "world" && ent.initialPosition.world
          ? ent.initialPosition.world.x
          : egoX + 40.0;
    if (x > egoX) {
      gap = x - egoX;
      break;
    }
  }
  return {
    egoSpeedRange: [egoSpeed, egoSpeed],
    initialGapRange: [gap, gap],
  };
}

function loadRoadNetwork(
  roadOption: string | undefined,
  doc: OpenScenarioDocument,
  scenarioAbsPath: string,
): OpenDriveDocument | undefined {
  const candidate = roadOption ?? doc.roadNetworkFile;
  if (!candidate) return undefined;
  const resolved = path.isAbsolute(candidate)
    ? candidate
    : roadOption
      ? path.resolve(process.cwd(), candidate)
      : path.resolve(path.dirname(scenarioAbsPath), candidate);
  if (!fs.existsSync(resolved)) {
    if (roadOption) {
      throw new CliError(`[openscenario] Road network file not found: ${resolved}`, {
        exitCode: 1,
        code: "FILE_NOT_FOUND",
      });
    }
    return undefined;
  }
  const xodrContent = fs.readFileSync(resolved, "utf-8");
  return parseOpenDrive(xodrContent, path.basename(resolved));
}

export const OpenScenarioCommand: CommandModule<Record<string, unknown>, Record<string, unknown>> = {
  command: "openscenario <action> [files...]",
  describe: "Inspect, lint, simulate, falsify, prove, and lower ASAM OpenSCENARIO scenario files (.xosc, .osc)",
  builder: (yargs) => {
    return yargs
      .positional("action", {
        description: "Action to perform (inspect, lint, simulate, falsify, prove, to-dae, to-modelica)",
        type: "string",
        choices: ["inspect", "summary", "lint", "simulate", "falsify", "prove", "to-dae", "to-modelica"],
        demandOption: true,
      })
      .positional("files", {
        description: "OpenSCENARIO scenario file(s) (.xosc, .osc) to process",
        type: "string",
        array: true,
      })
      .option("out", {
        alias: ["o", "output"],
        description: "Output file path (e.g. for Modelica export, counterexample .xosc, or proof manifest JSON)",
        type: "string",
      })
      .option("duration", {
        alias: "d",
        description: "Simulation duration in seconds (default: 10.0)",
        type: "number",
      })
      .option("road", {
        description: "OpenDRIVE road network file (.xodr) to couple into simulation/verification",
        type: "string",
      })
      .option("param", {
        description: "Parameter domain for falsification (name=min:max)",
        type: "string",
        array: true,
      })
      .option("max-evals", {
        description: "Maximum evaluations for STL falsification (default: 80)",
        type: "number",
      })
      .option("mu", {
        description: "Tire-road friction coefficient mu (default: 0.85)",
        type: "number",
      })
      .option("ego-speed", {
        description: "Ego speed range min:max (m/s) for ODD reachability proof",
        type: "string",
      })
      .option("gap", {
        description: "Initial gap range min:max (m) for ODD reachability proof",
        type: "string",
      });
  },
  handler: async (argv) => {
    const action = argv["action"] as string;
    const files = (argv["files"] as string[]) ?? [];
    const out = argv["out"] as string | undefined;
    const duration = argv["duration"] as number | undefined;
    const roadOption = argv["road"] as string | undefined;
    const rawParams = (argv["param"] as string[] | undefined) ?? [];
    const maxEvals = argv["max-evals"] as number | undefined;
    const mu = argv["mu"] as number | undefined;
    const egoSpeedSpec = argv["ego-speed"] as string | undefined;
    const gapSpec = argv["gap"] as string | undefined;

    const inputs = resolveCliInputFiles(files, {
      emptyErrorMessage: "[openscenario] No OpenSCENARIO file(s) specified.",
      notFoundErrorMessage: (absPath) => `[openscenario] File not found: ${absPath}`,
    });

    for (const { rawFile: file, absPath, baseName, content } of inputs) {
      const doc = parseOpenScenario(content, path.basename(absPath));
      const roadNetwork = loadRoadNetwork(roadOption, doc, absPath);

      switch (action) {
        case "inspect":
        case "summary": {
          console.log(`\n=== OpenSCENARIO Summary: ${path.basename(file)} ===`);
          console.log(`Description:    ${doc.header.description || "N/A"}`);
          console.log(`Version:        ASAM OpenSCENARIO v${doc.header.revMajor}.${doc.header.revMinor}`);
          console.log(`Author:         ${doc.header.author || "N/A"}`);
          if (doc.roadNetworkFile) {
            console.log(`Road Network:   ${doc.roadNetworkFile}`);
          }
          console.log(`Entities:       ${doc.entities.size}`);
          for (const ent of doc.entities.values()) {
            console.log(
              `  - ${ent.name} (${ent.isEgo ? "Ego " : ""}${ent.objectType}) [max speed: ${ent.performance?.maxSpeed ?? 50} m/s]`,
            );
          }
          console.log(`Init Actions:   ${doc.initActions.length}`);
          console.log(`Stories:        ${doc.stories.length}`);
          for (const s of doc.stories) {
            console.log(`  Story '${s.name}': ${s.acts.length} acts`);
            for (const a of s.acts) {
              console.log(`    Act '${a.name}': ${a.maneuverGroups.length} maneuver groups`);
            }
          }
          break;
        }

        case "lint": {
          const diags = lintOpenScenario(doc);
          if (diags.length === 0) {
            console.log(`[openscenario] Clean scenario: 0 diagnostics in ${path.basename(file)}.`);
          } else {
            console.log(`[openscenario] Found ${diags.length} diagnostic(s) in ${path.basename(file)}:`);
            for (const d of diags) {
              const loc = d.range ? `:${d.range.startLine}:${d.range.startColumn}` : "";
              console.log(`  [${file}${loc}] ${d.severity.toUpperCase()}: [M${d.code}] ${d.message}`);
            }
            if (hasErrorDiagnostics(diags)) {
              process.exitCode = 1;
            }
          }
          break;
        }

        case "simulate": {
          const simRes = simulateScenario(doc, { duration, roadNetwork, frictionMu: mu });
          console.log(`\n=== OpenSCENARIO Simulation: ${path.basename(file)} ===`);
          console.log(`Duration:         ${simRes.totalDuration.toFixed(1)} s (${simRes.stepsCount} steps)`);
          console.log(`Minimum TTC:      ${simRes.minTtc.toFixed(2)} s`);
          console.log(`Minimum Distance: ${simRes.minDistance.toFixed(2)} m`);
          console.log(`Collision State:  ${simRes.hasCollision ? "VIOLATION (Collision)" : "SAFE (No Collision)"}`);
          console.log(`Safety Warnings:  ${simRes.violations.length}`);
          if (simRes.violations.length > 0) {
            for (const v of simRes.violations) {
              console.log(`  - [${v.kind}] t=${v.time.toFixed(1)}s: ${v.description}`);
            }
          }
          console.log("Final Actor Positions:");
          for (const [name, state] of Object.entries(simRes.finalStates)) {
            console.log(
              `  - ${name}: x=${state.x.toFixed(1)}m, y=${state.y.toFixed(1)}m, speed=${state.speed.toFixed(1)}m/s, lane=${state.lane}`,
            );
          }
          break;
        }

        case "falsify": {
          let domains: ParameterDomain[];
          try {
            domains = rawParams.map(parseParamDomainSpec);
          } catch (err: unknown) {
            throw new CliError(`[openscenario] ${err instanceof Error ? err.message : String(err)}`, {
              exitCode: 1,
              code: "INVALID_PARAM_DOMAIN",
              cause: err,
            });
          }

          const falsifyRes = falsifyScenario(doc, {
            domains,
            maxEvaluations: maxEvals,
            duration,
            roadNetwork,
            frictionMu: mu,
          });

          console.log(`\n=== OpenSCENARIO STL Formal Falsification: ${path.basename(file)} ===`);
          console.log(`Status:           ${falsifyRes.status}`);
          console.log(`Evaluations:      ${falsifyRes.evaluations}`);
          console.log(`Worst Robustness: ${falsifyRes.worstRobustness.toFixed(4)}`);
          console.log(`Best Parameters:  ${JSON.stringify(falsifyRes.bestParams)}`);
          for (const specRes of falsifyRes.stlReport.results) {
            console.log(
              `  - [${specRes.evaluation.isSatisfied ? "PASS" : "FAIL"}] ${specRes.name}: rho=${specRes.evaluation.robustness.toFixed(4)}`,
            );
          }

          if (falsifyRes.status === "FALSIFIED") {
            if (out && falsifyRes.counterexampleXosc) {
              writeOrPreviewTextOutput(falsifyRes.counterexampleXosc, out, {
                writtenMessage: (outPath) => `[openscenario] Wrote counterexample .xosc to ${outPath}`,
              });
            }
            process.exitCode = 1;
          }
          break;
        }

        case "prove": {
          const defaults = inferDefaultOddRanges(doc);
          let egoSpeedRange = defaults.egoSpeedRange;
          let initialGapRange = defaults.initialGapRange;
          try {
            if (egoSpeedSpec !== undefined) {
              egoSpeedRange = parseRangeSpec(egoSpeedSpec, "--ego-speed");
            }
            if (gapSpec !== undefined) {
              initialGapRange = parseRangeSpec(gapSpec, "--gap");
            }
          } catch (err: unknown) {
            throw new CliError(`[openscenario] ${err instanceof Error ? err.message : String(err)}`, {
              exitCode: 1,
              code: "INVALID_RANGE_SPEC",
              cause: err,
            });
          }

          const proofRes = verifyOddReachability(doc, {
            egoSpeedRange,
            initialGapRange,
            roadNetwork,
            frictionMuRange: mu !== undefined ? [mu, mu] : undefined,
            duration: duration ?? 5.0,
          });

          console.log(`\n=== OpenSCENARIO ODD Reachability Proof: ${path.basename(file)} ===`);
          console.log(`Verdict:              ${proofRes.verdict}`);
          console.log(`Boxes Checked:        ${proofRes.refinementBoxesChecked}`);
          console.log(`Min Gap Lower Bound:  ${proofRes.minGapLowerBound.toFixed(3)} m`);
          console.log(`Min RSS Margin LB:    ${proofRes.minRssMarginLowerBound.toFixed(3)} m`);
          console.log(`Min Friction LB:      ${proofRes.minFrictionMarginLowerBound.toFixed(3)} m/s^2`);
          console.log(`Manifest ID:          ${proofRes.proofManifest.manifestId}`);
          console.log(`Certified Compliant:  ${proofRes.proofManifest.isCertifiedCompliant}`);
          if (proofRes.counterexampleParams) {
            console.log(`Counterexample:       ${JSON.stringify(proofRes.counterexampleParams)}`);
          }

          if (out) {
            writeOrPreviewTextOutput(JSON.stringify(proofRes.proofManifest, null, 2), out, {
              writtenMessage: (outPath) => `[openscenario] Wrote proof manifest JSON to ${outPath}`,
            });
          }
          if (proofRes.verdict === "FALSIFIED") {
            process.exitCode = 1;
          }
          break;
        }

        case "to-dae": {
          const dae = lowerOpenScenarioToDae(doc);
          console.log(`\n=== OpenSCENARIO DAE Lowering: ${path.basename(file)} ===`);
          console.log(`Arena Variables:  ${dae.variables().length}`);
          console.log(`Arena Equations:  ${dae.equations().length}`);
          break;
        }

        case "to-modelica": {
          const moCode = openScenarioToModelica(doc, baseName);
          writeOrPreviewTextOutput(moCode, out, {
            writtenMessage: (outPath) => `[openscenario] Exported Modelica model to ${outPath}`,
          });
          break;
        }
      }
    }
  },
};
