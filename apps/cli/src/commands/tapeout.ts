// SPDX-License-Identifier: AGPL-3.0-or-later

import { runLibreLaneBackend, type OpenPdkTarget } from "@modelscript/eda/backends";
import { exportSpef, parseSpef } from "@modelscript/eda/formats";
import { TapeoutIncrementalSession, type TapeoutSessionResult } from "@modelscript/eda/incremental";
import {
  BUILTIN_PDK_MANIFESTS,
  CleanroomPdkProvider,
  FsPdkCache,
  HttpRangePdkProvider,
  decodeMspdkContainer,
  runRtlToGdsiiTapeoutWithPdk,
  type PdkManifest,
} from "@modelscript/eda/pdk";
import { runRtlToGdsiiTapeout, type TapeoutResult } from "@modelscript/eda/pnr";
import {
  certifyTapeoutManifest,
  runElectroThermalDieAnalysis,
  runSignoffDrcDeck,
  runSiliconYieldAnalysis,
  verifyGdsiiLvs,
} from "@modelscript/eda/signoff";
import { runAffineSetBasedSta } from "@modelscript/eda/sta";
import { detectRtlLanguage } from "@modelscript/eda/synth";
import { gdsiiToDieShotPng, type GdsiiDieStyle } from "@modelscript/gdsii";
import { vhdlToVerilog } from "@modelscript/vhdl";
import fs from "node:fs";
import path from "node:path";
import type { CommandModule } from "yargs";

export interface IncrementalTapeoutPassInput {
  rtlSource: string;
  language?: "verilog" | "vhdl" | undefined;
  extraSources?: readonly string[] | undefined;
  topModule?: string | undefined;
  placerMode?: "auto" | "force" | "electrostatic" | undefined;
  utilization?: number | undefined;
  clockPeriodNs?: number | undefined;
  verifyLec?: boolean | undefined;
  dieStyle?: GdsiiDieStyle | undefined;
  gdsOutPath?: string | undefined;
  pngOutPath?: string | undefined;
  forceColdRebuild?: boolean | undefined;
}

/**
 * Executes a single incremental RTL-to-GDSII pass on a stateful `TapeoutIncrementalSession`
 * and optionally persists `.gds` and `.png` outputs to disk.
 */
export function runIncrementalTapeoutPass(
  session: TapeoutIncrementalSession,
  input: IncrementalTapeoutPassInput,
): TapeoutSessionResult {
  const res = session.run({
    rtlSource: input.rtlSource,
    language: input.language,
    extraSources: input.extraSources,
    topModule: input.topModule,
    placerMode: input.placerMode,
    utilization: input.utilization,
    clockPeriodNs: input.clockPeriodNs ?? 2.5,
    verifyLec: input.verifyLec,
    dieStyle: input.dieStyle,
    forceColdRebuild: input.forceColdRebuild,
  });

  if (input.gdsOutPath) {
    fs.writeFileSync(input.gdsOutPath, res.tapeout.gdsBytes);
  }
  if (input.pngOutPath) {
    const pngBytes =
      res.tapeout.diePng ??
      gdsiiToDieShotPng(res.tapeout.library, {
        width: 1024,
        height: 1024,
        style: input.dieStyle ?? "optical-microscope",
      });
    fs.writeFileSync(input.pngOutPath, pngBytes);
  }

  return res;
}

interface TapeoutArgs {
  file: string;
  extraFiles: (string | undefined)[] | undefined;
  top: string | undefined;
  output: string | undefined;
  png: string | undefined;
  style: GdsiiDieStyle;
  utilization: number;
  verify: boolean;
  signoff: boolean;
  manifest: string | undefined;
  backend: "native" | "librelane";
  pdk: "cleanroom-180" | OpenPdkTarget;
  track: string | undefined;
  corner: string | undefined;
  mirror: string | undefined;
  mspdk: string | undefined;
  docker: boolean;
  placer: "auto" | "force" | "electrostatic";
  watch: boolean;
  clockPeriod: number;
}

export const Tapeout: CommandModule<{}, TapeoutArgs> = {
  command: "tapeout <file>",
  describe: "Synthesize, formally verify (SAT LEC), place, route, and export Verilog or VHDL RTL to binary GDSII",
  builder: (yargs) =>
    yargs
      .positional("file", {
        demandOption: true,
        description: "input Verilog (.v/.sv) or VHDL (.vhd/.vhdl) RTL file",
        type: "string",
      })
      .option("output", {
        alias: "o",
        description: "output binary .gds file path (defaults to <basename>.gds)",
        type: "string",
      })
      .option("png", {
        description: "optional photorealistic die-shot PNG output path",
        type: "string",
      })
      .option("style", {
        description: "die-shot optical style when --png is specified",
        choices: ["optical-microscope", "iridescent", "darkfield", "sem"] as const,
        default: "optical-microscope" as const,
      })
      .option("utilization", {
        alias: "u",
        description: "core standard-cell row utilization (0.2 to 0.9)",
        type: "number",
        default: 0.65,
      })
      .option("verify", {
        description: "run CDCL SAT Logic Equivalence Checking (LEC) after synthesis",
        type: "boolean",
        default: true,
      })
      .option("signoff", {
        description: "run full signoff (Affine STA, VF2 LVS, Density/Antenna DRC, Yield UQ, Thermal, ProofManifest)",
        type: "boolean",
        default: false,
      })
      .option("manifest", {
        description: "optional output path for signed DigitalThreadProofManifest JSON",
        type: "string",
      })
      .option("backend", {
        description: "tapeout execution backend ('native' cleanroom GDSII or 'librelane' open PDK flow)",
        choices: ["native", "librelane"] as const,
        default: "native" as const,
      })
      .option("extraFiles", {
        alias: "extra-files",
        description: "additional Verilog/VHDL source files for multi-file hierarchical synthesis",
        type: "array",
        string: true,
      })
      .option("top", {
        description: "explicit top module name for hierarchical designs",
        type: "string",
      })
      .option("pdk", {
        description: "target PDK ('cleanroom-180', 'sky130A', 'gf180mcuD', or 'ihp-sg13g2')",
        choices: ["cleanroom-180", "sky130A", "gf180mcuD", "ihp-sg13g2"] as const,
        default: "cleanroom-180" as const,
      })
      .option("track", {
        description: "standard-cell track id inside selected PDK",
        type: "string",
      })
      .option("corner", {
        description: "PVT corner id inside selected track",
        type: "string",
      })
      .option("mirror", {
        description: "optional S3 or GitHub Releases mirror base URL for PDK streaming",
        type: "string",
      })
      .option("mspdk", {
        description: "path to an offline single-file .mspdk container archive",
        type: "string",
      })
      .option("docker", {
        description: "allow Docker fallback when native librelane executable is absent",
        type: "boolean",
        default: false,
      })
      .option("placer", {
        description: "global placement solver ('auto' uses electrostatic above 200 cells)",
        choices: ["auto", "force", "electrostatic"] as const,
        default: "auto" as const,
      })
      .option("watch", {
        alias: "w",
        description: "watch input RTL files and re-run incremental tapeout on changes",
        type: "boolean",
        default: false,
      })
      .option("clockPeriod", {
        alias: "clock-period",
        description: "target clock period in nanoseconds for incremental STA",
        type: "number",
        default: 2.5,
      }),
  handler: async (args) => {
    const inputPath = path.resolve(args.file);
    if (!fs.existsSync(inputPath)) {
      console.error(`Input file not found: '${inputPath}'`);
      process.exitCode = 1;
      return;
    }

    const extraPaths: string[] = [];
    for (const rel of args.extraFiles ?? []) {
      if (!rel) continue;
      const p = path.resolve(rel);
      if (fs.existsSync(p)) {
        extraPaths.push(p);
      }
    }

    if (args.watch && args.backend === "native") {
      const gdsOut = args.output
        ? path.resolve(args.output)
        : path.resolve(path.dirname(inputPath), `${path.basename(inputPath, path.extname(inputPath))}.gds`);
      const pngOut = args.png ? path.resolve(args.png) : undefined;

      const session = new TapeoutIncrementalSession();
      const executePass = (): void => {
        try {
          const rtlSource = fs.readFileSync(inputPath, "utf-8");
          const extraSources = extraPaths.filter((p) => fs.existsSync(p)).map((p) => fs.readFileSync(p, "utf-8"));
          const ext = path.extname(inputPath).toLowerCase();
          const language: "verilog" | "vhdl" =
            ext === ".vhd" || ext === ".vhdl"
              ? "vhdl"
              : ext === ".v" || ext === ".sv"
                ? "verilog"
                : detectRtlLanguage(rtlSource);

          const res = runIncrementalTapeoutPass(session, {
            rtlSource,
            language,
            extraSources: extraSources.length > 0 ? extraSources : undefined,
            topModule: args.top,
            placerMode: args.placer,
            utilization: args.utilization,
            clockPeriodNs: args.clockPeriod,
            verifyLec: args.verify,
            dieStyle: args.style,
            gdsOutPath: gdsOut,
            pngOutPath: pngOut,
          });
          const drcErrs = res.tapeout.drcDiagnostics.filter((d) => d.severity === "error").length;
          console.log(
            `[watch] mode=${res.stats.lastMode} elapsed=${res.stats.elapsedMs.toFixed(1)}ms drc=${drcErrs} wns=${res.sta.wnsNs}ns`,
          );
        } catch (err) {
          console.error(`[watch] error: ${err instanceof Error ? err.message : String(err)}`);
        }
      };

      executePass();

      const watchFiles = Array.from(new Set([inputPath, ...extraPaths]));
      const watchers: fs.FSWatcher[] = [];
      let debounceTimer: ReturnType<typeof setTimeout> | null = null;

      const triggerRebuild = (): void => {
        if (debounceTimer) clearTimeout(debounceTimer);
        debounceTimer = setTimeout(() => {
          debounceTimer = null;
          executePass();
        }, 100);
      };

      for (const fPath of watchFiles) {
        watchers.push(fs.watch(fPath, triggerRebuild));
      }

      await new Promise<void>((resolvePromise) => {
        const cleanup = (): void => {
          if (debounceTimer) {
            clearTimeout(debounceTimer);
            debounceTimer = null;
          }
          for (const w of watchers) {
            try {
              w.close();
            } catch {
              // Ignore watcher close errors
            }
          }
          session.dispose();
          process.off("SIGINT", cleanup);
          process.off("SIGTERM", cleanup);
          resolvePromise();
        };
        process.on("SIGINT", cleanup);
        process.on("SIGTERM", cleanup);
      });
      return;
    }

    const rtlSource = fs.readFileSync(inputPath, "utf-8");
    const extraSources: string[] = extraPaths.map((p) => fs.readFileSync(p, "utf-8"));
    const ext = path.extname(inputPath).toLowerCase();
    const detectedLanguage: "verilog" | "vhdl" =
      ext === ".vhd" || ext === ".vhdl"
        ? "vhdl"
        : ext === ".v" || ext === ".sv"
          ? "verilog"
          : detectRtlLanguage(rtlSource);

    let result: TapeoutResult;
    if (args.mspdk) {
      const mspdkPath = path.resolve(args.mspdk);
      if (!fs.existsSync(mspdkPath)) {
        console.error(`Offline .mspdk archive not found: '${mspdkPath}'`);
        process.exitCode = 1;
        return;
      }
      const decoded = decodeMspdkContainer(fs.readFileSync(mspdkPath));
      const pdkRes = await runRtlToGdsiiTapeoutWithPdk(rtlSource, decoded.toMemoryProvider(), {
        language: detectedLanguage,
        topModule: args.top,
        extraSources: extraSources.length > 0 ? extraSources : undefined,
        placerMode: args.placer,
        utilization: args.utilization,
        verifyLec: args.verify,
        renderPng: Boolean(args.png),
        dieStyle: args.style,
        trackId: args.track,
        cornerId: args.corner,
      });
      result = pdkRes.tapeout;
      console.log(
        `Offline .mspdk Loaded: ${pdkRes.pdkId} (${pdkRes.trackId} @ ${pdkRes.cornerId}, ${pdkRes.streamedCellsCount} cell macros)`,
      );
    } else if (args.pdk === "cleanroom-180" && !args.track && !args.corner && !args.mirror) {
      result = runRtlToGdsiiTapeout(rtlSource, {
        language: detectedLanguage,
        topModule: args.top,
        extraSources: extraSources.length > 0 ? extraSources : undefined,
        placerMode: args.placer,
        utilization: args.utilization,
        verifyLec: args.verify,
        renderPng: Boolean(args.png),
        dieStyle: args.style,
      });
    } else {
      const manifest: PdkManifest = BUILTIN_PDK_MANIFESTS[args.pdk] ?? BUILTIN_PDK_MANIFESTS["cleanroom-180"]!;
      const provider =
        manifest.id === "cleanroom-180"
          ? new CleanroomPdkProvider()
          : new HttpRangePdkProvider({
              manifest,
              mirrors: args.mirror
                ? [{ kind: "http", baseUrl: args.mirror, priority: 0 }, ...manifest.mirrors]
                : manifest.mirrors,
              cache: new FsPdkCache(),
            });
      try {
        const pdkRes = await runRtlToGdsiiTapeoutWithPdk(rtlSource, provider, {
          language: detectedLanguage,
          topModule: args.top,
          extraSources: extraSources.length > 0 ? extraSources : undefined,
          placerMode: args.placer,
          utilization: args.utilization,
          verifyLec: args.verify,
          renderPng: Boolean(args.png),
          dieStyle: args.style,
          trackId: args.track,
          cornerId: args.corner,
        });
        result = pdkRes.tapeout;
        console.log(
          `PDK Streamed: ${pdkRes.pdkId} (${pdkRes.trackId} @ ${pdkRes.cornerId}, ${pdkRes.streamedCellsCount} cell macros)`,
        );
      } catch (err) {
        console.warn(`[pdk] Falling back to cleanroom-180 (${err instanceof Error ? err.message : String(err)})`);
        result = runRtlToGdsiiTapeout(rtlSource, {
          language: detectedLanguage,
          topModule: args.top,
          extraSources: extraSources.length > 0 ? extraSources : undefined,
          placerMode: args.placer,
          utilization: args.utilization,
          verifyLec: args.verify,
          renderPng: Boolean(args.png),
          dieStyle: args.style,
        });
      }
    }

    if (args.backend === "librelane") {
      const verilogText = detectedLanguage === "vhdl" ? vhdlToVerilog(rtlSource, args.top) : rtlSource;
      const verilogFile = `${result.moduleName || path.basename(inputPath, ext)}.v`;
      const verilogSources: Record<string, string> = { [verilogFile]: verilogText };
      const verilogFiles = [verilogFile];
      (args.extraFiles ?? []).forEach((rel, idx) => {
        if (!rel) return;
        const p = path.resolve(rel);
        if (!fs.existsSync(p)) return;
        const raw = fs.readFileSync(p, "utf-8");
        const isVhd = path.extname(p).toLowerCase().startsWith(".vhd") || detectRtlLanguage(raw) === "vhdl";
        const fname = isVhd ? `extra_${idx}_${path.basename(p, path.extname(p))}.v` : path.basename(p);
        verilogSources[fname] = isVhd ? vhdlToVerilog(raw) : raw;
        verilogFiles.push(fname);
      });
      const workDir = args.output
        ? path.dirname(path.resolve(args.output))
        : path.resolve(path.dirname(inputPath), `${result.moduleName || path.basename(inputPath, ext)}_librelane`);
      const targetOpenPdk: OpenPdkTarget = args.pdk === "cleanroom-180" ? "sky130A" : args.pdk;
      const ll = runLibreLaneBackend({
        designName: result.moduleName,
        verilogFiles,
        verilogSources,
        outputDir: workDir,
        pdk: targetOpenPdk,
        useDocker: args.docker,
        coreUtilizationPct: Math.round(args.utilization * 100),
        targetDensity: args.utilization,
      });
      console.log(`LibreLane (${ll.bundle.pdk}) status: ${ll.status} (mode: ${ll.executionMode})`);
      console.log(`  Config:      ${ll.configPath ?? "(memory)"}`);
      console.log(`  SDC:         ${ll.sdcPath ?? "(memory)"}`);
      console.log(`  Script:      ${ll.scriptPath ?? "(memory)"}`);
      console.log(`  CLI Command: ${ll.bundle.cliCommand}`);
      if (ll.gdsOutputPath) {
        console.log(`  GDSII Out:   ${ll.gdsOutputPath}`);
      } else if (ll.stderr) {
        console.log(`  Note:        ${ll.stderr.trim()}`);
      }
      if (ll.status === "failed") {
        process.exitCode = 1;
        return;
      }
    }

    const gdsOut = args.output
      ? path.resolve(args.output)
      : path.resolve(path.dirname(inputPath), `${path.basename(inputPath, path.extname(inputPath))}.gds`);
    fs.writeFileSync(gdsOut, result.gdsBytes);

    if (args.png && result.diePng) {
      const pngOut = path.resolve(args.png);
      fs.writeFileSync(pngOut, result.diePng);
      console.log(`Die shot PNG: ${pngOut} (${result.diePng.length} bytes)`);
    }

    const errCount = result.drcDiagnostics.filter((d) => d.severity === "error").length;
    console.log(`Tapeout complete for '${result.moduleName}':`);
    console.log(
      `  Gates:       ${result.netlist.gateCount} cells (${result.netlist.cellAreaUm2} um^2, depth ${result.netlist.logicDepth})`,
    );
    if (result.lec) {
      console.log(`  SAT LEC:     ${result.lec.summary}`);
    }
    console.log(
      `  Placement:   ${result.placement.numRows} rows, ${(result.placement.utilization * 100).toFixed(1)}% util, HPWL ${result.placement.hpwlUm} um`,
    );
    console.log(`  Routing:     ${result.routing.totalWirelengthUm} um wirelength, ${result.routing.viaCount} vias`);
    console.log(`  DRC Errors:  ${errCount}`);
    console.log(`  GDSII Out:   ${gdsOut} (${result.gdsBytes.length} bytes)`);

    if (args.signoff || args.manifest) {
      const spef = parseSpef(exportSpef(result.routing, result.placement));
      const sta = runAffineSetBasedSta(result.netlist, { spef, clockPeriodNs: 5.0 });
      const lvs = verifyGdsiiLvs(result.netlist, result.placement);
      const drc = runSignoffDrcDeck(result.library);
      const yieldRes = runSiliconYieldAnalysis(result.netlist, { clockPeriodNs: 5.0 });
      const thermal = runElectroThermalDieAnalysis(result.placement, { clockFreqMHz: Math.min(500, sta.maxFreqMHz) });
      const manifest = certifyTapeoutManifest({
        rtlSource,
        tapeout: result,
        sta,
        lvs,
        drc,
        yieldResult: yieldRes,
        thermalResult: thermal,
      });

      console.log(`  Affine STA:  WNS ${sta.wnsNs} ns, Fmax ${sta.maxFreqMHz} MHz, CPPR +${sta.cpprCreditNs} ns`);
      console.log(`  VF2 LVS:     ${lvs.summary}`);
      console.log(`  Yield UQ:    ${yieldRes.estimatedYieldPct}% (${yieldRes.betaSigma} sigma)`);
      console.log(
        `  Thermal/IR:  max ${thermal.maxTempC} C, power ${thermal.totalPowerMw} mW, max IR ${thermal.maxIrDropMv} mV`,
      );
      console.log(
        `  Manifest:    ${manifest.isCertifiedCompliant ? "CERTIFIED COMPLIANT" : "NON-COMPLIANT"} (${manifest.compositeRootHash.slice(0, 16)}...)`,
      );

      if (args.manifest) {
        const manifestOut = path.resolve(args.manifest);
        fs.writeFileSync(manifestOut, JSON.stringify(manifest, null, 2));
        console.log(`  Proof JSON:  ${manifestOut}`);
      }
    }
  },
};
