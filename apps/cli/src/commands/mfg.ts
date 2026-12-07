// SPDX-License-Identifier: AGPL-3.0-or-later

import { OpcAasxPackager } from "@modelscript/exchange";
import {
  calibrateManufacturingOverlay,
  compileProcessPlanArtifacts,
  createReferenceTi64BracketPlan,
  createWorkpieceState,
  distillUmpSurrogate,
  executeProcessPlan,
  executeUmp,
  exportProcessPlanToSsdXml,
  isWorkpieceInSpec,
  optimizeUmpParameters,
  REFERENCE_MATERIALS,
  runProcessPlanUq,
  runShadowTwinSync,
  validateProcessPlanGraph,
  validateUmpBinding,
  verifyProcessPlanSafety,
  type CompileTarget,
  type ParameterBound,
  type ProcessPlanDefinition,
  type WorkpieceState,
} from "@modelscript/manufacturing";
import type { ManufacturingFidelity } from "@modelscript/runtime";
import AdmZip from "adm-zip";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { Argv, CommandModule } from "yargs";
import { buildApiHeaders, normalizeApiUrl } from "../util/api-client.js";
import { CliError, isCliError } from "../util/cli-error.js";
import { computePackageContentHash } from "../util/package-verify.js";
import { signPackageContentHash } from "../util/signing.js";

export type MfgAction =
  "validate" | "simulate" | "optimize" | "uq" | "distill" | "verify" | "export-ssp" | "compile" | "calibrate";

export type MfgCompileTargetArg = CompileTarget | "all";

export interface MfgArgs {
  action: MfgAction;
  target?: string | undefined;
  fidelity?: ManufacturingFidelity | undefined;
  compileTarget?: MfgCompileTargetArg | undefined;
  samples?: number | undefined;
  seed?: number | undefined;
  out?: string | undefined;
  json?: boolean | undefined;
  publishOverlay?: boolean | undefined;
  sign?: boolean | undefined;
  key?: string | undefined;
  auditOut?: string | undefined;
  upload?: boolean | undefined;
  apiUrl?: string | undefined;
}

export type UploadOverlayResult = {
  ok: boolean;
  status: number;
  url: string;
  body: unknown;
};

/** Uploads a calibrated overlay `.msx.zip` bundle directly to the package registry. */
export async function uploadCalibratedOverlayBundle(options: {
  apiUrl: string;
  packageName: string;
  version: string;
  zipBuffer: Buffer;
  contentHash: string;
  signature?: string | undefined;
  token?: string | undefined;
  fetchFn?:
    | ((
        url: string,
        init: RequestInit,
      ) => Promise<{
        ok: boolean;
        status: number;
        json(): Promise<unknown>;
        text(): Promise<string>;
      }>)
    | undefined;
}): Promise<UploadOverlayResult> {
  const baseUrl = normalizeApiUrl(options.apiUrl);
  let packagePath: string;
  if (options.packageName.startsWith("@")) {
    const slashIdx = options.packageName.indexOf("/");
    if (slashIdx > 0 && slashIdx < options.packageName.length - 1) {
      const scope = options.packageName.slice(0, slashIdx);
      const name = options.packageName.slice(slashIdx + 1);
      packagePath = `/api/v1/packages/${scope}/${name}/${options.version}`;
    } else {
      packagePath = `/api/v1/packages/${options.packageName}/${options.version}`;
    }
  } else {
    packagePath = `/api/v1/packages/${options.packageName}/${options.version}`;
  }

  const url = `${baseUrl}${packagePath}`;
  const headers: Record<string, string> = {
    ...buildApiHeaders({
      token: options.token,
      contentType: "application/zip",
    }),
    "x-content-sha256": options.contentHash,
    ...(options.signature ? { "x-package-signature": options.signature } : {}),
  };

  const doFetch = options.fetchFn ?? fetch;
  const res = await doFetch(url, {
    method: "PUT",
    headers,
    body: new Uint8Array(options.zipBuffer),
  });

  let body: unknown = null;
  const rawText = await res.text();
  if (rawText.trim().length > 0) {
    try {
      body = JSON.parse(rawText);
    } catch {
      body = rawText;
    }
  } else if (typeof res.json === "function") {
    try {
      body = await res.json();
    } catch {
      body = null;
    }
  }

  return {
    ok: res.ok,
    status: res.status,
    url,
    body,
  };
}

export interface MfgActionOutcome {
  exitCode: number;
  payload: unknown;
  text: string;
}

function defaultReferenceWorkpiece(): WorkpieceState {
  return createWorkpieceState({
    id: "wp-ti64-bracket-ref",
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

function loadTargetPlan(
  target: string | undefined,
  fidelity: ManufacturingFidelity,
): { plan: ProcessPlanDefinition; initialWorkpiece: WorkpieceState } {
  const cleaned = target?.trim();
  if (!cleaned || cleaned === "reference") {
    return {
      plan: createReferenceTi64BracketPlan(fidelity),
      initialWorkpiece: defaultReferenceWorkpiece(),
    };
  }

  const resolved = path.resolve(cleaned);
  if (!existsSync(resolved)) {
    throw new Error(`Process plan target not found: ${resolved}`);
  }
  const parsed = JSON.parse(readFileSync(resolved, "utf-8")) as
    ProcessPlanDefinition | { plan: ProcessPlanDefinition; initialWorkpiece?: WorkpieceState | undefined };

  if ("plan" in parsed && parsed.plan) {
    return {
      plan: parsed.plan,
      initialWorkpiece: parsed.initialWorkpiece ?? defaultReferenceWorkpiece(),
    };
  }
  return {
    plan: parsed as ProcessPlanDefinition,
    initialWorkpiece: defaultReferenceWorkpiece(),
  };
}

function defaultBoundsForUmp(umpName: string): ParameterBound[] {
  const lower = umpName.toLowerCase();
  if (lower.includes("lpbf") || lower.includes("additive")) {
    return [
      { name: "laserPowerW", min: 200, max: 360, steps: 4 },
      { name: "scanSpeedMmS", min: 900, max: 1500, steps: 4 },
    ];
  }
  if (lower.includes("heat")) {
    return [
      { name: "soakTempK", min: 960, max: 1120, steps: 4 },
      { name: "soakTimeMin", min: 60, max: 180, steps: 4 },
    ];
  }
  return [
    { name: "spindleRpm", min: 3000, max: 7500, steps: 4 },
    { name: "feedMmMin", min: 350, max: 900, steps: 4 },
  ];
}

function writeOutFile(outPath: string, content: string): void {
  const resolved = path.resolve(outPath);
  mkdirSync(path.dirname(resolved), { recursive: true });
  writeFileSync(resolved, content, "utf-8");
}

/** Executes a manufacturing action programmatically and returns structured output + exit code. */
export function runMfgAction(args: MfgArgs): MfgActionOutcome {
  const fidelity: ManufacturingFidelity = args.fidelity ?? "L0-dae";
  const { plan, initialWorkpiece } = loadTargetPlan(args.target, fidelity);

  switch (args.action) {
    case "validate": {
      const graphErrors = validateProcessPlanGraph(plan);
      const bindingReports = plan.nodes
        .filter((n) => n.kind === "ump" && n.binding)
        .map((n) => ({
          nodeId: n.id,
          ump: n.binding!.ump.name,
          report: validateUmpBinding(n.binding!),
        }));
      const allValid = graphErrors.length === 0 && bindingReports.every((r) => r.report.valid);
      return {
        exitCode: allValid ? 0 : 1,
        payload: { valid: allValid, graphErrors, bindings: bindingReports },
        text: allValid
          ? `✓ Process plan '${plan.name}' validated (${bindingReports.length} UMP bindings, 0 errors).`
          : `✗ Process plan '${plan.name}' failed validation (${graphErrors.length} graph error(s)).`,
      };
    }

    case "simulate": {
      const result = executeProcessPlan(plan, initialWorkpiece, { defaultFidelity: fidelity });
      const k = result.finalWorkpiece.kpis;
      return {
        exitCode: result.valid ? 0 : 1,
        payload: result,
        text: `✓ Simulated '${plan.name}' [${fidelity}]: steps=${result.steps.length}, inSpec=${isWorkpieceInSpec(result.finalWorkpiece)}, cycle=${k.cycleTimeSec}s, energy=${k.energyKwh} kWh, co2=${k.co2Kg} kg, cost=$${k.costUsd}.`,
      };
    }

    case "optimize": {
      const umpNodes = plan.nodes.filter((n) => n.kind === "ump" && n.binding);
      const targetNode = umpNodes[umpNodes.length - 1];
      if (!targetNode?.binding) {
        throw new Error(`Process plan '${plan.name}' contains no UMP node to optimize.`);
      }
      const optRes = optimizeUmpParameters({
        binding: targetNode.binding,
        workpiece: initialWorkpiece,
        fidelity,
        baseParameters: targetNode.parameters,
        bounds: defaultBoundsForUmp(targetNode.binding.ump.name),
        objectives: ["cycleTimeSec", "energyKwh", "surfaceRoughnessRaUm"],
        requireInSpec: false,
      });
      return {
        exitCode: 0,
        payload: { nodeId: targetNode.id, ...optRes },
        text: `✓ Pareto optimization for '${targetNode.id}': evaluated ${optRes.evaluatedCount} combinations, ${optRes.paretoFront.length} non-dominated point(s) on Pareto front.`,
      };
    }

    case "uq": {
      const samples = typeof args.samples === "number" && args.samples > 1 ? Math.floor(args.samples) : 40;
      const seed = typeof args.seed === "number" ? Math.floor(args.seed) : 42;
      const cncNode = plan.nodes.find((n) => n.kind === "ump");
      const uqRes = runProcessPlanUq(plan, initialWorkpiece, {
        samples,
        seed,
        fidelity,
        distributions: cncNode
          ? [{ nodeId: cncNode.id, parameter: "laserPowerW", mean: 280, std: 8, min: 240, max: 320 }]
          : [],
      });
      return {
        exitCode: 0,
        payload: uqRes,
        text: `✓ UQ (${uqRes.samples} samples, seed=${uqRes.seed}): yield=${(uqRes.yieldRate * 100).toFixed(1)}%, meanEnergy=${uqRes.kpiMean.energyKwh} kWh, features=${uqRes.featureStats.length}.`,
      };
    }

    case "distill": {
      const umpNodes = plan.nodes.filter((n) => n.kind === "ump" && n.binding);
      const targetNode = umpNodes[umpNodes.length - 1];
      if (!targetNode?.binding) {
        throw new Error(`Process plan '${plan.name}' contains no UMP node to distill.`);
      }
      const distilled = distillUmpSurrogate({
        binding: targetNode.binding,
        workpiece: initialWorkpiece,
        sourceFidelity: fidelity === "L3-surrogate" ? "L1-cosim" : fidelity,
        baseParameters: targetNode.parameters,
        bounds: defaultBoundsForUmp(targetNode.binding.ump.name),
      });
      if (args.out) {
        writeOutFile(args.out, JSON.stringify(distilled, null, 2) + "\n");
      }
      return {
        exitCode: 0,
        payload: { nodeId: targetNode.id, ...distilled },
        text: `✓ Distilled L3 surrogate for '${targetNode.id}' from ${distilled.sampleCount} DOE points${args.out ? ` -> ${args.out}` : ""}.`,
      };
    }

    case "verify": {
      const report = verifyProcessPlanSafety(plan, initialWorkpiece, undefined, { fidelity });
      return {
        exitCode: report.passed ? 0 : 1,
        payload: report,
        text: report.passed
          ? `✓ Formal safety verification passed (${report.checks.length}/${report.checks.length} invariants satisfied).`
          : `✗ Formal safety verification failed (${report.checks.filter((c) => !c.passed).length} violated invariant(s)).`,
      };
    }

    case "export-ssp": {
      const xml = exportProcessPlanToSsdXml(plan);
      if (args.out) {
        writeOutFile(args.out, xml);
      }
      return {
        exitCode: 0,
        payload: { format: "ssp-1.0-ssd", bytes: Buffer.byteLength(xml, "utf-8"), xml },
        text: args.out
          ? `✓ Exported SSP 1.0 SystemStructureDescription XML (${Buffer.byteLength(xml, "utf-8")} bytes) -> ${args.out}`
          : xml,
      };
    }

    case "compile": {
      const requested = args.compileTarget ?? "all";
      const targets: CompileTarget[] = requested === "all" ? ["gcode", "plcopen", "ros2", "qif", "aasx"] : [requested];
      const simRes = executeProcessPlan(plan, initialWorkpiece, { defaultFidelity: fidelity });
      const artifacts = compileProcessPlanArtifacts(plan, simRes.finalWorkpiece, targets);
      const writtenFiles: string[] = [];

      if (args.out) {
        const outDir = path.resolve(args.out);
        mkdirSync(outDir, { recursive: true });
        for (const art of artifacts) {
          const dest = path.join(outDir, art.filename);
          writeFileSync(dest, art.content, "utf-8");
          writtenFiles.push(dest);
        }
        const aasArt = artifacts.find((a) => a.target === "aasx");
        if (aasArt) {
          const aasxBytes = OpcAasxPackager.buildAasx({
            aasJson: aasArt.content,
            files: artifacts.filter((a) => a.target !== "aasx").map((a) => ({ path: a.filename, data: a.content })),
          });
          const aasxPath = path.join(outDir, `${plan.id}.aasx`);
          writeFileSync(aasxPath, aasxBytes);
          writtenFiles.push(aasxPath);
        }
      }

      return {
        exitCode: simRes.valid ? 0 : 1,
        payload: { targets, artifacts, writtenFiles },
        text: args.out
          ? `✓ Compiled ${artifacts.length} shop-floor artifact(s) (${writtenFiles.length} file(s)) -> ${args.out}`
          : `✓ Compiled ${artifacts.length} shop-floor artifact(s): ${artifacts.map((a) => a.filename).join(", ")}.`,
      };
    }

    case "calibrate": {
      const umpNodes = plan.nodes.filter((n) => n.kind === "ump" && n.binding);
      const targetNode = umpNodes[umpNodes.length - 1];
      if (!targetNode?.binding) {
        throw new Error(`Process plan '${plan.name}' contains no UMP node to calibrate.`);
      }
      const req = {
        stepId: targetNode.id,
        binding: targetNode.binding,
        workpiece: initialWorkpiece,
        fidelity,
        parameters: { ...(targetNode.binding.processParameters ?? {}), ...(targetNode.parameters ?? {}) },
      };
      const predicted = executeUmp(req);
      const liveSamples = predicted.telemetry.map((s) => ({
        timeSec: s.timeSec,
        powerKw: Number((s.powerKw * 1.22).toFixed(4)),
        ...(s.cuttingForceN !== undefined ? { cuttingForceN: Number((s.cuttingForceN * 1.22).toFixed(2)) } : {}),
        temperatureK: s.temperatureK,
      }));
      const twinReport = runShadowTwinSync(req, liveSamples, { fidelity });
      const baseManifest =
        Object.values(targetNode.binding.materials)[0] ??
        Object.values(targetNode.binding.tools)[0] ??
        targetNode.binding.ump;
      const overlay = calibrateManufacturingOverlay({
        baseManifest,
        overlayPackageName: `${baseManifest.name}-calibrated`,
        overlayVersion: `${baseManifest.version}-cal.1`,
        twinReport,
        workpiece: initialWorkpiece,
      });

      if (args.out) {
        writeOutFile(args.out, overlay.overlayYaml);
      }

      let auditRecord:
        | {
            schema: string;
            timestamp: string;
            stepId: string;
            basePackage: { name: string; version: string };
            overlayPackage: { name: string; version: string };
            calibratedDeltas: typeof overlay.calibratedDeltas;
            twinAlarms: typeof twinReport.alarms;
            complianceStandards: readonly ["21-CFR-Part-11", "AS9100"];
            contentHash: string;
            bundlePath: string;
            signature?: string | undefined;
            publicKeySpki?: string | undefined;
          }
        | undefined;

      if (args.publishOverlay || args.auditOut) {
        const auditBase = {
          schema: "modelscript.calibration-audit.v1",
          timestamp: new Date().toISOString(),
          stepId: twinReport.stepId,
          basePackage: {
            name: baseManifest.name,
            version: baseManifest.version,
          },
          overlayPackage: {
            name: overlay.overlayManifest.name,
            version: overlay.overlayManifest.version,
          },
          calibratedDeltas: overlay.calibratedDeltas,
          twinAlarms: twinReport.alarms,
          complianceStandards: ["21-CFR-Part-11", "AS9100"] as const,
        };

        const zip = new AdmZip();
        zip.addFile("modelscript.yaml", Buffer.from(overlay.overlayYaml, "utf-8"));
        zip.addFile("calibration-audit.json", Buffer.from(JSON.stringify(auditBase, null, 2) + "\n", "utf-8"));
        const zipBuf = zip.toBuffer();
        const contentHash = computePackageContentHash(zipBuf);
        const signed = args.sign && args.key ? signPackageContentHash(contentHash, args.key) : undefined;

        const rawPkgName = overlay.overlayManifest.name;
        const safeOverlayPkg = rawPkgName.startsWith("@")
          ? rawPkgName.slice(1).replace(/[/\\]/g, "-")
          : rawPkgName.replace(/[/\\]/g, "-");
        const bundleDir = args.out
          ? path.dirname(path.resolve(args.out))
          : args.auditOut
            ? path.dirname(path.resolve(args.auditOut))
            : process.cwd();
        const bundlePath = path.join(bundleDir, `${safeOverlayPkg}.msx.zip`);
        mkdirSync(bundleDir, { recursive: true });
        writeFileSync(bundlePath, zipBuf);

        auditRecord = {
          ...auditBase,
          contentHash,
          bundlePath,
          ...(signed
            ? {
                signature: signed.signature,
                ...(signed.publicKeySpki ? { publicKeySpki: signed.publicKeySpki } : {}),
              }
            : {}),
        };

        if (args.auditOut) {
          writeOutFile(args.auditOut, JSON.stringify(auditRecord, null, 2) + "\n");
        }
      }

      const writtenParts: string[] = [];
      if (args.out) writtenParts.push(`overlay -> ${args.out}`);
      if (auditRecord) writtenParts.push(`bundle -> ${auditRecord.bundlePath}`);
      if (args.auditOut) writtenParts.push(`audit -> ${args.auditOut}`);

      return {
        exitCode: 0,
        payload: { twinReport, ...overlay, ...(auditRecord ? { audit: auditRecord } : {}) },
        text:
          writtenParts.length > 0
            ? `✓ ${overlay.summary} Wrote ${writtenParts.join(", ")}`
            : `✓ ${overlay.summary}\n${overlay.overlayYaml}`,
      };
    }
  }
}

const VALID_MFG_ACTIONS: readonly MfgAction[] = [
  "validate",
  "simulate",
  "optimize",
  "uq",
  "distill",
  "verify",
  "export-ssp",
  "compile",
  "calibrate",
];

export const Mfg: CommandModule<{}, MfgArgs> = {
  command: "mfg <action> [target]",
  describe: "Validate, simulate, optimize, distill, verify, and export Unit Manufacturing Process plans",
  builder: (yargs) => {
    return yargs
      .positional("action", {
        description: "Manufacturing workflow action",
        choices: VALID_MFG_ACTIONS,
        demandOption: true,
      })
      .positional("target", {
        description: "Path to process plan JSON or 'reference' for the built-in Ti-6Al-4V bracket plan",
        type: "string",
        default: "reference",
      })
      .option("fidelity", {
        description: "Simulation fidelity level",
        choices: ["L0-dae", "L1-cosim", "L2-continuum", "L3-surrogate"] as const,
        default: "L0-dae" as const,
      })
      .option("samples", {
        description: "Monte Carlo sample count for 'uq'",
        type: "number",
        default: 40,
      })
      .option("seed", {
        description: "Deterministic PRNG seed for 'uq'",
        type: "number",
        default: 42,
      })
      .option("out", {
        alias: "o",
        description: "Output file or directory path for 'distill', 'export-ssp', or 'compile'",
        type: "string",
      })
      .option("compile-target", {
        alias: "t",
        description: "Execution target for 'compile' (gcode, plcopen, ros2, qif, aasx, all)",
        choices: ["gcode", "plcopen", "ros2", "qif", "aasx", "all"] as const,
        default: "all" as const,
      })
      .option("json", {
        description: "Print structured JSON output",
        type: "boolean",
        default: false,
      })
      .option("publish-overlay", {
        description: "Bundle calibrated overlay and audit record into a .msx.zip archive for 'calibrate'",
        type: "boolean",
        default: false,
      })
      .option("sign", {
        description: "Sign calibrated overlay bundle content hash with --key for 'calibrate'",
        type: "boolean",
        default: false,
      })
      .option("key", {
        description: "Path or PEM string of private signing key for 'calibrate --sign'",
        type: "string",
      })
      .option("audit-out", {
        description: "Output JSON path for FDA 21 CFR Part 11 / AS9100 calibration audit dossier",
        type: "string",
      })
      .option("upload", {
        description: "Upload calibrated overlay bundle directly to the package registry for 'calibrate'",
        type: "boolean",
        default: false,
      })
      .option("api-url", {
        description: "Override package registry API base URL for 'calibrate --upload'",
        type: "string",
      }) as unknown as Argv<MfgArgs>;
  },
  handler: async (args) => {
    try {
      const outcome = runMfgAction(args);
      if (args.json) {
        console.log(JSON.stringify(outcome.payload, null, 2));
      } else {
        console.log(outcome.text);
      }
      if (outcome.exitCode !== 0) {
        process.exitCode = outcome.exitCode;
        return;
      }

      if (args.action === "calibrate" && args.upload) {
        const payload = outcome.payload as {
          audit?: {
            overlayPackage: { name: string; version: string };
            contentHash: string;
            bundlePath: string;
            signature?: string | undefined;
          };
        };
        if (args.publishOverlay && payload.audit) {
          const resolvedApiUrl = args.apiUrl ?? normalizeApiUrl();
          const zipBuffer = readFileSync(payload.audit.bundlePath);
          const uploadRes = await uploadCalibratedOverlayBundle({
            apiUrl: resolvedApiUrl,
            packageName: payload.audit.overlayPackage.name,
            version: payload.audit.overlayPackage.version,
            zipBuffer,
            contentHash: payload.audit.contentHash,
            signature: payload.audit.signature,
          });
          if (!uploadRes.ok) {
            throw new CliError(`Registry upload failed (${uploadRes.status}) at ${uploadRes.url}`, {
              exitCode: 1,
              code: "UPLOAD_FAILED",
            });
          }
          console.log(`✓ Uploaded calibrated overlay to ${uploadRes.url} (status ${uploadRes.status}).`);
        } else if (!args.publishOverlay) {
          throw new CliError("Error: --upload requires --publish-overlay to create a .msx.zip bundle.", {
            exitCode: 1,
            code: "MISSING_OPTION",
          });
        }
      }
    } catch (err) {
      if (isCliError(err)) throw err;
      throw new CliError(`Error: ${err instanceof Error ? err.message : String(err)}`, {
        exitCode: 1,
        code: "MFG_ERROR",
        cause: err,
      });
    }
  },
};
