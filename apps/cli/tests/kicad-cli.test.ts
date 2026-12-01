// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  KiCadBomCommand,
  KiCadDatasetCommand,
  KiCadDrcCommand,
  KiCadEcoCommand,
  KiCadFillZonesCommand,
  KiCadFromIpc2581Command,
  KiCadGerberCommand,
  KiCadLintCommand,
  KiCadParasiticsCommand,
  KiCadPlotCommand,
  KiCadPosCommand,
  KiCadRepairCommand,
  KiCadStlCommand,
  KiCadThermalCommand,
  KiCadToIdxCommand,
  KiCadToIpc2581Command,
  KiCadToSpecctraCommand,
  KiCadTouchstoneCommand,
  KiCadVerifyCommand,
} from "../src/commands/kicad.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SCRATCH_DIR = path.resolve(__dirname, ".scratch-kicad-cli");

const SAMPLE_PCB = `(kicad_pcb
  (version 20240108)
  (setup
    (stackup
      (layer "F.Cu" (type "copper") (thickness 0.035))
      (layer "dielectric 1" (type "prepreg") (thickness 0.2) (material "FR4") (epsilon_r 4.3))
      (layer "B.Cu" (type "copper") (thickness 0.035))
    )
  )
  (net 0 "")
  (net 1 "RF_OUT")
  (footprint "Resistor_SMD:R_0603" (layer "F.Cu") (at 10 10)
    (property "Reference" "R1") (property "Value" "50")
    (pad "1" smd rect (at -0.8 0) (size 0.9 0.9) (layers "F.Cu") (net 1 "RF_OUT"))
  )
  (gr_rect (start 0 0) (end 40 30) (layer "Edge.Cuts") (width 0.1))
  (segment (start 9.2 10) (end 30 10) (width 0.35) (layer "F.Cu") (net 1))
)`;

const DIFF_SKEW_PCB = `(kicad_pcb
  (version 20240108)
  (net 0 "")
  (net 1 "USB_DP")
  (net 2 "USB_DN")
  (footprint "Resistor_SMD:R_0603" (layer "F.Cu") (at 5 5 90)
    (property "Reference" "R1") (property "Value" "22")
    (pad "1" smd rect (at -0.8 0) (size 0.8 0.8) (layers "F.Cu") (net 1 "USB_DP"))
  )
  (footprint "Capacitor_SMD:C_0603" (layer "B.Cu") (at 15 5 180)
    (attr smd dnp)
    (property "Reference" "C1") (property "Value" "100nF")
    (pad "1" smd rect (at -0.8 0) (size 0.8 0.8) (layers "B.Cu") (net 2 "USB_DN"))
  )
  (gr_rect (start 0 0) (end 40 30) (layer "Edge.Cuts") (width 0.1))
  (segment (start 5 5) (end 25 5) (width 0.2) (layer "F.Cu") (net 1))
  (segment (start 5 10) (end 10 10) (width 0.2) (layer "F.Cu") (net 2))
)`;

describe("@modelscript/cli — KiCad ECAD Subcommands", () => {
  it("runs lint, parasitics, to-ipc2581, and from-ipc2581 end-to-end", async () => {
    fs.mkdirSync(SCRATCH_DIR, { recursive: true });
    const pcbFile = path.join(SCRATCH_DIR, "board.kicad_pcb");
    const ipcFile = path.join(SCRATCH_DIR, "board.ipc2581.xml");
    const roundTripFile = path.join(SCRATCH_DIR, "roundtrip.kicad_pcb");
    fs.writeFileSync(pcbFile, SAMPLE_PCB, "utf-8");

    const logs: string[] = [];
    const origLog = console.log;
    console.log = (...args: unknown[]) => logs.push(args.map(String).join(" "));

    try {
      await KiCadLintCommand.handler({ file: pcbFile, format: "json", _: [], $0: "msx" });
      const lintOut = JSON.parse(logs.pop()!) as { kind: string; diagnostics: unknown[] };
      assert.strictEqual(lintOut.kind, "kicad_pcb");
      assert.strictEqual(lintOut.diagnostics.length, 0);

      await KiCadParasiticsCommand.handler({ file: pcbFile, tempRise: 10, format: "json", _: [], $0: "msx" });
      const paraOut = JSON.parse(logs.pop()!) as { nets: Record<string, { totalLengthMm: number }> };
      assert(paraOut.nets.RF_OUT!.totalLengthMm > 20);

      await KiCadToIpc2581Command.handler({ file: pcbFile, out: ipcFile, _: [], $0: "msx" });
      assert(fs.existsSync(ipcFile));
      assert(fs.readFileSync(ipcFile, "utf-8").includes("<IPC-2581"));

      await KiCadFromIpc2581Command.handler({ file: ipcFile, out: roundTripFile, _: [], $0: "msx" });
      assert(fs.existsSync(roundTripFile));
      assert(fs.readFileSync(roundTripFile, "utf-8").includes("(kicad_pcb"));

      const idxFile = path.join(SCRATCH_DIR, "board.idx");
      await KiCadToIdxCommand.handler({ file: pcbFile, out: idxFile, _: [], $0: "msx" });
      assert(fs.existsSync(idxFile));
      assert(fs.readFileSync(idxFile, "utf-8").includes("<EDMDDataSet"));

      const dsnFile = path.join(SCRATCH_DIR, "board.dsn");
      await KiCadToSpecctraCommand.handler({ file: pcbFile, out: dsnFile, _: [], $0: "msx" });
      assert(fs.existsSync(dsnFile));
      assert(fs.readFileSync(dsnFile, "utf-8").includes("(pcb board"));

      const gerberOutDir = path.join(SCRATCH_DIR, "gerbers");
      await KiCadGerberCommand.handler({ file: pcbFile, json: true, _: [], $0: "msx" });
      const gerberSummary = JSON.parse(logs.pop()!) as {
        files: Array<{ filename: string; layer: string; format: string; bytes: number }>;
      };
      assert(gerberSummary.files.some((f) => f.filename === "TopCopper.gbr" && f.format === "RS-274X" && f.bytes > 0));
      assert(gerberSummary.files.some((f) => f.filename === "BoardOutline.gbr"));

      await KiCadGerberCommand.handler({ file: pcbFile, outputDir: gerberOutDir, json: true, _: [], $0: "msx" });
      assert(fs.existsSync(path.join(gerberOutDir, "TopCopper.gbr")));
      assert(fs.existsSync(path.join(gerberOutDir, "BoardOutline.gbr")));
    } finally {
      console.log = origLog;
      fs.rmSync(SCRATCH_DIR, { recursive: true, force: true });
    }
  });

  it("detects K5002 diff-pair skew in lint and drc, and exports bom and pos", async () => {
    fs.mkdirSync(SCRATCH_DIR, { recursive: true });
    const skewPcbFile = path.join(SCRATCH_DIR, "diff.kicad_pcb");
    const bomCsvFile = path.join(SCRATCH_DIR, "bom.csv");
    const posCsvFile = path.join(SCRATCH_DIR, "pos.csv");
    fs.writeFileSync(skewPcbFile, DIFF_SKEW_PCB, "utf-8");

    const logs: string[] = [];
    const origLog = console.log;
    console.log = (...args: unknown[]) => logs.push(args.map(String).join(" "));

    try {
      await KiCadLintCommand.handler({ file: skewPcbFile, format: "json", maxSkew: 0.5, _: [], $0: "msx" });
      const lintOut = JSON.parse(logs.pop()!) as { diagnostics: Array<{ code: string; message: string }> };
      assert(
        lintOut.diagnostics.some((d) => d.code === "K5002"),
        "Expected K5002 in kicad lint",
      );

      await KiCadDrcCommand.handler({ file: skewPcbFile, format: "json", maxSkew: 0.5, _: [], $0: "msx" });
      const drcOut = JSON.parse(logs.pop()!) as { violations: Array<{ rule: string; message: string }> };
      assert(
        drcOut.violations.some((v) => v.rule === "K5002"),
        "Expected K5002 in kicad drc",
      );

      await KiCadBomCommand.handler({
        file: skewPcbFile,
        format: "csv",
        excludeDnp: true,
        output: bomCsvFile,
        _: [],
        $0: "msx",
      });
      assert(fs.existsSync(bomCsvFile));
      const bomCsv = fs.readFileSync(bomCsvFile, "utf-8");
      assert(bomCsv.includes("Reference,Qty,Value,Footprint,DNP"));
      assert(bomCsv.includes('"R1",1,"22","Resistor_SMD:R_0603",""'));
      assert(!bomCsv.includes('"C1"'), "Expected DNP component C1 to be excluded");

      await KiCadBomCommand.handler({ file: skewPcbFile, format: "json", _: [], $0: "msx" });
      const bomJson = JSON.parse(logs.pop()!) as Array<{ refs: string[]; dnp: boolean }>;
      assert.strictEqual(bomJson.length, 2);

      await KiCadPosCommand.handler({ file: skewPcbFile, format: "csv", output: posCsvFile, _: [], $0: "msx" });
      assert(fs.existsSync(posCsvFile));
      const posCsv = fs.readFileSync(posCsvFile, "utf-8");
      assert(posCsv.includes("Ref,Val,Package,PosX,PosY,Rot,Side"));
      assert(posCsv.includes('"C1","100nF","Capacitor_SMD:C_0603",15.0000,5.0000,180.0000,"bottom"'));
      assert(posCsv.includes('"R1","22","Resistor_SMD:R_0603",5.0000,5.0000,90.0000,"top"'));
    } finally {
      console.log = origLog;
      fs.rmSync(SCRATCH_DIR, { recursive: true, force: true });
    }
  });

  it("detects silkscreen-over-pad and solder-mask-bridge warnings in kicad drc", async () => {
    fs.mkdirSync(SCRATCH_DIR, { recursive: true });
    const pcbFile = path.join(SCRATCH_DIR, "dfm-silk-mask.kicad_pcb");
    const proFile = path.join(SCRATCH_DIR, "dfm-silk-mask.kicad_pro");
    const pcbContent = `(kicad_pcb
  (version 20240108)
  (net 0 "")
  (net 1 "NET_A")
  (net 2 "NET_B")
  (footprint "Test:DualPad" (layer "F.Cu") (at 10 10)
    (property "Reference" "U1") (property "Value" "TEST")
    (pad "1" smd rect (at 0 0) (size 1.0 1.0) (layers "F.Cu" "F.Mask") (solder_mask_margin 0.05) (net 1 "NET_A"))
    (pad "2" smd rect (at 1.2 0) (size 1.0 1.0) (layers "F.Cu" "F.Mask") (solder_mask_margin 0.05) (net 2 "NET_B"))
  )
  (gr_line (start 9.0 10.0) (end 10.6 10.0) (width 0.15) (layer "F.SilkS"))
  (gr_rect (start 0 0) (end 40 30) (layer "Edge.Cuts") (width 0.1))
)`;
    fs.writeFileSync(pcbFile, pcbContent, "utf-8");

    const logs: string[] = [];
    const origLog = console.log;
    console.log = (...args: unknown[]) => logs.push(args.map(String).join(" "));

    try {
      await KiCadDrcCommand.handler({
        file: pcbFile,
        format: "json",
        solderMaskBridge: 0.25,
        _: [],
        $0: "msx",
      });
      const drcOut = JSON.parse(logs.pop()!) as {
        violations: Array<{ rule: string; severity: string; message: string }>;
      };
      const silkWarn = drcOut.violations.find((v) => v.rule === "silkscreen-over-pad");
      const maskWarn = drcOut.violations.find((v) => v.rule === "solder-mask-bridge");
      assert(silkWarn, "Expected silkscreen-over-pad violation in kicad drc output");
      assert.strictEqual(silkWarn.severity, "warning");
      assert(maskWarn, "Expected solder-mask-bridge violation in kicad drc output");
      assert.strictEqual(maskWarn.severity, "warning");

      fs.writeFileSync(
        proFile,
        JSON.stringify({
          board: {
            design_settings: {
              rules: {
                solder_mask_min_width: 0.25,
              },
            },
          },
        }),
        "utf-8",
      );
      await KiCadDrcCommand.handler({
        file: pcbFile,
        format: "json",
        _: [],
        $0: "msx",
      });
      const drcFromPro = JSON.parse(logs.pop()!) as {
        violations: Array<{ rule: string; severity: string; message: string }>;
      };
      assert(
        drcFromPro.violations.some((v) => v.rule === "solder-mask-bridge" && v.severity === "warning"),
        "Expected solder-mask-bridge warning from sibling .kicad_pro solder_mask_min_width",
      );
    } finally {
      console.log = origLog;
      fs.rmSync(SCRATCH_DIR, { recursive: true, force: true });
    }
  });

  it("renders board/schematic SVGs with kicad plot and pours copper zones with kicad fill-zones", async () => {
    fs.mkdirSync(SCRATCH_DIR, { recursive: true });
    const pcbFile = path.join(SCRATCH_DIR, "unpoured.kicad_pcb");
    const pouredOutFile = path.join(SCRATCH_DIR, "poured.kicad_pcb");
    const schFile = path.join(SCRATCH_DIR, "simple.kicad_sch");
    const boardSvgFile = path.join(SCRATCH_DIR, "board.svg");
    const schSvgFile = path.join(SCRATCH_DIR, "sch.svg");

    fs.writeFileSync(
      pcbFile,
      `(kicad_pcb
  (version 20240108)
  (net 0 "")
  (net 1 "GND")
  (gr_rect (start 0 0) (end 20 20) (layer "Edge.Cuts") (width 0.1))
  (zone (net 1) (net_name "GND") (layer "F.Cu") (clearance 0.25)
    (polygon (pts (xy 1 1) (xy 19 1) (xy 19 19) (xy 1 19)))
  )
)`,
      "utf-8",
    );
    fs.writeFileSync(
      schFile,
      `(kicad_sch
  (version 20231120)
  (symbol (lib_id "Device:R") (at 50 50 0) (unit 1)
    (property "Reference" "R1" (at 50 45 0))
    (property "Value" "10k" (at 50 55 0))
  )
  (wire (pts (xy 40 50) (xy 60 50)))
)`,
      "utf-8",
    );

    const logs: string[] = [];
    const origLog = console.log;
    console.log = (...args: unknown[]) => logs.push(args.map(String).join(" "));

    try {
      await KiCadPlotCommand.handler({ file: pcbFile, output: boardSvgFile, theme: "light", _: [], $0: "msx" });
      assert(fs.existsSync(boardSvgFile));
      const boardSvg = fs.readFileSync(boardSvgFile, "utf-8");
      assert(boardSvg.includes("<svg") && boardSvg.includes("</svg>"));

      await KiCadPlotCommand.handler({ file: schFile, output: schSvgFile, _: [], $0: "msx" });
      assert(fs.existsSync(schSvgFile));
      const schSvg = fs.readFileSync(schSvgFile, "utf-8");
      assert(schSvg.includes("<svg") && schSvg.includes("R1"));

      await KiCadFillZonesCommand.handler({
        file: pcbFile,
        output: pouredOutFile,
        json: true,
        _: [],
        $0: "msx",
      });
      const fillOut = JSON.parse(logs.pop()!) as { zonesPoured: number; totalPolygons: number; outputPath?: string };
      assert.strictEqual(fillOut.zonesPoured, 1);
      assert(fillOut.totalPolygons >= 1, "Expected poured zone polygons");
      assert(fs.existsSync(pouredOutFile));
      const pouredSource = fs.readFileSync(pouredOutFile, "utf-8");
      assert(pouredSource.includes("(filled_polygon"), "Expected poured output .kicad_pcb to contain filled_polygon");
    } finally {
      console.log = origLog;
      fs.rmSync(SCRATCH_DIR, { recursive: true, force: true });
    }
  });

  it("runs verify, eco, touchstone, thermal, stl, and dataset end-to-end", async () => {
    fs.mkdirSync(SCRATCH_DIR, { recursive: true });
    const pcbFile = path.join(SCRATCH_DIR, "si_board.kicad_pcb");
    const schFile = path.join(SCRATCH_DIR, "si_board.kicad_sch");
    const ecoOutPcb = path.join(SCRATCH_DIR, "si_board_eco.kicad_pcb");
    const s4pFile = path.join(SCRATCH_DIR, "coupled.s4p");
    const datasetJsonFile = path.join(SCRATCH_DIR, "fault-repair.json");

    const siBoardPcb = `(kicad_pcb
  (version 20240108)
  (setup
    (stackup
      (layer "F.Cu" (type "copper") (thickness 0.035))
      (layer "dielectric 1" (type "prepreg") (thickness 0.2) (material "FR4") (epsilon_r 4.3))
      (layer "B.Cu" (type "copper") (thickness 0.035))
    )
  )
  (net 0 "")
  (net 1 "SIG_A")
  (net 2 "SIG_B")
  (net 3 "+3V3")
  (net 4 "GND")
  (footprint "Resistor_SMD:R_0603" (layer "F.Cu") (at 10 10)
    (property "Reference" "R1") (property "Value" "100")
    (pad "1" smd rect (at -0.8 0) (size 0.9 0.9) (layers "F.Cu") (net 1 "SIG_A"))
    (pad "2" smd rect (at 0.8 0) (size 0.9 0.9) (layers "F.Cu") (net 2 "SIG_B"))
  )
  (footprint "Capacitor_SMD:C_0603" (layer "F.Cu") (at 20 10)
    (property "Reference" "C1") (property "Value" "100nF")
    (pad "1" smd rect (at -0.8 0) (size 0.9 0.9) (layers "F.Cu") (net 3 "+3V3"))
    (pad "2" smd rect (at 0.8 0) (size 0.9 0.9) (layers "F.Cu") (net 4 "GND"))
  )
  (gr_rect (start 0 0) (end 50 40) (layer "Edge.Cuts") (width 0.1))
  (segment (start 5 10) (end 35 10) (width 0.35) (layer "F.Cu") (net 1))
  (segment (start 5 10.65) (end 35 10.65) (width 0.35) (layer "F.Cu") (net 2))
  (segment (start 5 20) (end 35 20) (width 0.8) (layer "F.Cu") (net 3))
)`;

    const siSch = `(kicad_sch
  (version 20231120)
  (symbol (lib_id "Device:R") (at 40 50 0) (unit 1)
    (property "Reference" "R1" (at 40 45 0))
    (property "Value" "1k" (at 40 55 0))
    (property "Footprint" "Resistor_SMD:R_0603" (at 40 60 0))
  )
  (symbol (lib_id "Device:C") (at 60 50 0) (unit 1)
    (property "Reference" "C1" (at 60 45 0))
    (property "Value" "100nF" (at 60 55 0))
    (property "Footprint" "Capacitor_SMD:C_0603" (at 60 60 0))
  )
  (symbol (lib_id "Device:R") (at 80 50 0) (unit 1)
    (property "Reference" "R2" (at 80 45 0))
    (property "Value" "4.7k" (at 80 55 0))
    (property "Footprint" "Resistor_SMD:R_0603" (at 80 60 0))
  )
)`;

    fs.writeFileSync(pcbFile, siBoardPcb, "utf-8");
    fs.writeFileSync(schFile, siSch, "utf-8");

    const logs: string[] = [];
    const origLog = console.log;
    const origExitCode = process.exitCode;
    console.log = (...args: unknown[]) => logs.push(args.map(String).join(" "));

    try {
      // 1. verify (failing target-z0 -> sets process.exitCode = 1)
      process.exitCode = undefined;
      await KiCadVerifyCommand.handler({
        file: pcbFile,
        targetZ0: 90,
        z0Tol: 2,
        maxSkew: 0.5,
        maxCrosstalk: 0.05,
        format: "json",
        _: [],
        $0: "msx",
      });
      const verifyFailOut = JSON.parse(logs.pop()!) as {
        sat: boolean;
        certificates: Array<{ net: string; certified: boolean }>;
        repairs: Array<{ kind: string; target: string }>;
        summary: string;
      };
      assert.strictEqual(verifyFailOut.sat, false);
      assert(verifyFailOut.certificates.length >= 2);
      assert(verifyFailOut.repairs.length >= 1);
      assert.strictEqual(process.exitCode, 1);
      process.exitCode = undefined;

      // verify pretty mode with wide tolerance
      await KiCadVerifyCommand.handler({
        file: pcbFile,
        targetZ0: 50,
        z0Tol: 40,
        maxCrosstalk: 0.9,
        format: "pretty",
        _: [],
        $0: "msx",
      });
      assert(logs.length > 0);
      logs.length = 0;
      process.exitCode = undefined;

      // 2. eco (JSON + write updated board)
      await KiCadEcoCommand.handler({
        schematic: schFile,
        pcb: pcbFile,
        output: ecoOutPcb,
        modelicaPrefix: "PowerStage",
        json: true,
        _: [],
        $0: "msx",
      });
      const ecoOut = JSON.parse(logs.pop()!) as {
        eco: {
          addFootprints: Array<{ refDes: string }>;
          updateValues: Array<{ refDes: string; from: string; to: string }>;
        };
        thread: {
          links: Array<{ kind: string }>;
          modelicaBindings: string[];
          mcadAnchors: unknown[];
        };
        outputPath?: string;
      };
      assert(ecoOut.eco.addFootprints.some((a) => a.refDes === "R2"));
      assert(ecoOut.eco.updateValues.some((u) => u.refDes === "R1" && u.from === "100" && u.to === "1k"));
      assert(ecoOut.thread.modelicaBindings.some((b) => b.startsWith("PowerStage.")));
      assert(ecoOut.thread.mcadAnchors.length >= 2);
      assert(fs.existsSync(ecoOutPcb));
      const updatedPcbText = fs.readFileSync(ecoOutPcb, "utf-8");
      assert(updatedPcbText.includes('"R2"'));

      // 3. touchstone (.s4p export + json)
      await KiCadTouchstoneCommand.handler({
        file: pcbFile,
        netA: "SIG_A",
        netB: "SIG_B",
        zref: 50,
        fstart: 1e6,
        fstop: 2e9,
        points: 11,
        output: s4pFile,
        json: true,
        _: [],
        $0: "msx",
      });
      const touchOut = JSON.parse(logs.pop()!) as {
        format: string;
        netA: string;
        netB?: string;
        frequenciesHz: number[];
        content: string;
      };
      assert.strictEqual(touchOut.format, "s4p");
      assert.strictEqual(touchOut.netA, "SIG_A");
      assert.strictEqual(touchOut.netB, "SIG_B");
      assert.strictEqual(touchOut.frequenciesHz.length, 11);
      assert(fs.existsSync(s4pFile));
      assert(fs.readFileSync(s4pFile, "utf-8").includes("# HZ S DB R 50"));

      // 4. thermal
      await KiCadThermalCommand.handler({
        file: pcbFile,
        ambient: 30,
        current: 1.5,
        format: "json",
        _: [],
        $0: "msx",
      });
      const thermalOut = JSON.parse(logs.pop()!) as {
        converged: boolean;
        ambientTempC: number;
        maxTempC: number;
        perNet: Array<{ net: string; powerW: number }>;
      };
      assert.strictEqual(thermalOut.converged, true);
      assert.strictEqual(thermalOut.ambientTempC, 30);
      assert(thermalOut.maxTempC >= 30);
      assert(thermalOut.perNet.length >= 2);

      // 5. stl (passing + failing)
      process.exitCode = undefined;
      await KiCadStlCommand.handler({
        file: pcbFile,
        driveV: 3.3,
        minHighV: 2.5,
        maxOvershootV: 5.0,
        powerV: 3.3,
        maxDroopV: 0.5,
        format: "json",
        _: [],
        $0: "msx",
      });
      const stlPassOut = JSON.parse(logs.pop()!) as {
        allSatisfied: boolean;
        results: Array<{ id: string; satisfied: boolean }>;
        trace: { time: number[]; signals: Record<string, number[]> };
      };
      assert.strictEqual(stlPassOut.allSatisfied, true);
      assert.strictEqual(stlPassOut.results.length, 3);
      assert.strictEqual(stlPassOut.trace.time.length, 201);
      assert.strictEqual(process.exitCode, undefined);

      await KiCadStlCommand.handler({
        file: pcbFile,
        driveV: 3.3,
        minHighV: 4.5,
        maxOvershootV: 5.0,
        powerV: 3.3,
        maxDroopV: 0.5,
        format: "pretty",
        _: [],
        $0: "msx",
      });
      assert.strictEqual(process.exitCode, 1);
      process.exitCode = undefined;
      logs.length = 0;

      // 6. dataset (hypergraph + fault-repair)
      await KiCadDatasetCommand.handler({
        file: pcbFile,
        mode: "hypergraph",
        schematic: schFile,
        _: [],
        $0: "msx",
      });
      const hgOut = JSON.parse(logs.pop()!) as {
        nodes: Array<{ kind: string }>;
        edges: Array<{ kind: string }>;
        labels: { netCount: number };
      };
      assert(hgOut.nodes.some((n) => n.kind === "symbol"));
      assert(hgOut.edges.some((e) => e.kind === "sch_pcb_link"));
      assert(hgOut.labels.netCount >= 3);

      await KiCadDatasetCommand.handler({
        file: pcbFile,
        mode: "fault-repair",
        seed: 42,
        count: 4,
        output: datasetJsonFile,
        _: [],
        $0: "msx",
      });
      assert(fs.existsSync(datasetJsonFile));
      const dsSamples = JSON.parse(fs.readFileSync(datasetJsonFile, "utf-8")) as Array<{
        id: string;
        faultKind: string;
        verifiedFault: boolean;
        verifiedRepair: boolean;
      }>;
      assert.strictEqual(dsSamples.length, 4);
      assert(dsSamples.every((s) => s.verifiedFault && s.verifiedRepair));

      // 7. repair (CEGIS closed-loop repair)
      const repairedOutFile = path.join(SCRATCH_DIR, "repaired.kicad_pcb");
      const brokenPcbFile = path.join(SCRATCH_DIR, "broken-repair.kicad_pcb");
      fs.writeFileSync(
        brokenPcbFile,
        `(kicad_pcb
  (version 20240108)
  (setup
    (stackup
      (layer "F.Cu" (type "copper") (thickness 0.035))
      (layer "dielectric 1" (type "prepreg") (thickness 0.2) (material "FR4") (epsilon_r 4.3))
      (layer "B.Cu" (type "copper") (thickness 0.035))
    )
  )
  (net 0 "")
  (net 1 "USB_DP")
  (net 2 "USB_DN")
  (net 3 "GND")
  (gr_rect (start 0 0) (end 40 40) (layer "Edge.Cuts") (width 0.1))
  (segment (start 5 10) (end 25 10) (width 0.12) (layer "F.Cu") (net 1))
  (segment (start 5 15) (end 20 15) (width 0.12) (layer "F.Cu") (net 2))
  (zone (net 3) (net_name "GND") (layer "B.Cu")
    (polygon (pts (xy 2 2) (xy 38 2) (xy 38 38) (xy 2 38)))
  )
)`,
        "utf-8",
      );
      await KiCadRepairCommand.handler({
        file: brokenPcbFile,
        output: repairedOutFile,
        targetZ0: 50,
        z0Tol: 8,
        maxSkew: 0.5,
        format: "json",
        _: [],
        $0: "msx",
      });
      const repairOut = JSON.parse(logs.pop()!) as {
        converged: boolean;
        initialSat: boolean;
        finalSat: boolean;
        appliedRepairs: string[];
      };
      assert.strictEqual(repairOut.initialSat, false);
      assert.strictEqual(repairOut.converged, true);
      assert.strictEqual(repairOut.finalSat, true);
      assert(repairOut.appliedRepairs.length > 0);
      assert(fs.existsSync(repairedOutFile));
      assert.strictEqual(process.exitCode, undefined);
    } finally {
      console.log = origLog;
      process.exitCode = origExitCode;
      fs.rmSync(SCRATCH_DIR, { recursive: true, force: true });
    }
  });
});
