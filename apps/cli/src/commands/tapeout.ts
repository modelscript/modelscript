// SPDX-License-Identifier: AGPL-3.0-or-later

import { runLibreLaneBackend, type OpenPdkTarget } from "@modelscript/eda/backends";
import { exportSpef, parseSpef } from "@modelscript/eda/formats";
import { runRtlToGdsiiTapeout } from "@modelscript/eda/pnr";
import {
  certifyTapeoutManifest,
  runElectroThermalDieAnalysis,
  runSignoffDrcDeck,
  runSiliconYieldAnalysis,
  verifyGdsiiLvs,
} from "@modelscript/eda/signoff";
import { runAffineSetBasedSta } from "@modelscript/eda/sta";
import { detectRtlLanguage } from "@modelscript/eda/synth";
import type { GdsiiDieStyle } from "@modelscript/gdsii";
import { vhdlToVerilog } from "@modelscript/vhdl";
import fs from "node:fs";
import path from "node:path";
import type { CommandModule } from "yargs";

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
  pdk: OpenPdkTarget;
  docker: boolean;
  placer: "auto" | "force" | "electrostatic";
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
        description: "target open PDK when using --backend librelane",
        choices: ["sky130A", "gf180mcuD", "ihp-sg13g2"] as const,
        default: "sky130A" as const,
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
      }),
  handler: async (args) => {
    const inputPath = path.resolve(args.file);
    if (!fs.existsSync(inputPath)) {
      console.error(`Input file not found: '${inputPath}'`);
      process.exitCode = 1;
      return;
    }

    const rtlSource = fs.readFileSync(inputPath, "utf-8");
    const extraSources: string[] = [];
    for (const rel of args.extraFiles ?? []) {
      if (!rel) continue;
      const p = path.resolve(rel);
      if (fs.existsSync(p)) {
        extraSources.push(fs.readFileSync(p, "utf-8"));
      }
    }
    const ext = path.extname(inputPath).toLowerCase();
    const detectedLanguage: "verilog" | "vhdl" =
      ext === ".vhd" || ext === ".vhdl"
        ? "vhdl"
        : ext === ".v" || ext === ".sv"
          ? "verilog"
          : detectRtlLanguage(rtlSource);

    const result = runRtlToGdsiiTapeout(rtlSource, {
      language: detectedLanguage,
      topModule: args.top,
      extraSources: extraSources.length > 0 ? extraSources : undefined,
      placerMode: args.placer,
      utilization: args.utilization,
      verifyLec: args.verify,
      renderPng: Boolean(args.png),
      dieStyle: args.style,
    });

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
      const ll = runLibreLaneBackend({
        designName: result.moduleName,
        verilogFiles,
        verilogSources,
        outputDir: workDir,
        pdk: args.pdk,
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
