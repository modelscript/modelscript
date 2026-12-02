// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  parseVivadoTimingReport,
  parseVivadoUtilizationReport,
  VivadoTclSession,
  type TclSessionTransport,
} from "../src/backends/vivado-tcl.js";

const SAMPLE_TIMING_PASS = `
Copyright 1986-2024 Xilinx, Inc. All Rights Reserved.
------------------------------------------------------------------------------------
| Tool Version : Vivado v.2024.1 (lin64)
| Design       : top_soc
| Device       : xc7a100t-csg324-1
------------------------------------------------------------------------------------

Timing Summary Report

------------------------------------------------------------------------------------------------
| Design Timing Summary
| ---------------------
------------------------------------------------------------------------------------------------

    WNS(ns)      TNS(ns)  TNS Failing Endpoints  TNS Total Endpoints      WHS(ns)      THS(ns)  THS Failing Endpoints  THS Total Endpoints     WPWS(ns)     TPWS(ns)  TPWS Failing Endpoints  TPWS Total Endpoints
    -------      -------  ---------------------  -------------------      -------      -------  ---------------------  -------------------     --------     --------  ----------------------  --------------------
      1.234        0.000                      0                 1542        0.085        0.000                      0                 1542        4.100        0.000                       0                   512

All user specified timing constraints are met.

------------------------------------------------------------------------------------------------
| Clock Summary
| -------------
------------------------------------------------------------------------------------------------

Clock                 Waveform(ns)         Period(ns)      Frequency(MHz)
-----                 ------------         ----------      --------------
sys_clk               {0.000 5.000}        10.000          100.000
axi_clk               {0.000 2.500}        5.000           200.000

------------------------------------------------------------------------------------------------
| Intra Clock Table
| -----------------
------------------------------------------------------------------------------------------------

Clock             WNS(ns)      TNS(ns)  TNS Failing Endpoints  TNS Total Endpoints      WHS(ns)      THS(ns)  THS Failing Endpoints  THS Total Endpoints
-----             -------      -------  ---------------------  -------------------      -------      -------  ---------------------  -------------------
sys_clk             1.234        0.000                      0                 1000        0.085        0.000                      0                 1000
axi_clk             0.412        0.000                      0                  542        0.102        0.000                      0                  542
`;

const SAMPLE_TIMING_FAIL = `
------------------------------------------------------------------------------------------------
| Design Timing Summary
| ---------------------
------------------------------------------------------------------------------------------------

    WNS(ns)      TNS(ns)  TNS Failing Endpoints  TNS Total Endpoints      WHS(ns)      THS(ns)  THS Failing Endpoints  THS Total Endpoints     WPWS(ns)     TPWS(ns)  TPWS Failing Endpoints  TPWS Total Endpoints
    -------      -------  ---------------------  -------------------      -------      -------  ---------------------  -------------------     --------     --------  ----------------------  --------------------
     -0.452      -12.340                     18                 2048        0.031        0.000                      0                 2048           NA           NA                       0                     0

Timing constraints are not met.
`;

const SAMPLE_UTILIZATION = `
1. CLB Logic
------------

+----------------------------+------+-------+------------+-----------+-------+
|          Site Type         | Used | Fixed | Prohibited | Available | Util% |
+----------------------------+------+-------+------------+-----------+-------+
| CLB LUTs*                  | 4120 |     0 |          0 |     63400 |  6.50 |
|   LUT as Logic             | 3900 |     0 |          0 |     63400 |  6.15 |
|   LUT as Memory            |  220 |     0 |          0 |     19000 |  1.16 |
| CLB Registers              | 6250 |     0 |          0 |    126800 |  4.93 |
|   Register as Flip Flop    | 6250 |     0 |          0 |    126800 |  4.93 |
+----------------------------+------+-------+------------+-----------+-------+

2. Memory
---------

+-------------------+------+-------+------------+-----------+-------+
|     Site Type     | Used | Fixed | Prohibited | Available | Util% |
+-------------------+------+-------+------------+-----------+-------+
| Block RAM Tile    |   16 |     0 |          0 |       135 | 11.85 |
|   RAMB36/FIFO*    |   14 |     0 |          0 |       135 | 10.37 |
+-------------------+------+-------+------------+-----------+-------+

3. DSP
------

+-----------+------+-------+------------+-----------+-------+
| Site Type | Used | Fixed | Prohibited | Available | Util% |
+-----------+------+-------+------------+-----------+-------+
| DSPs      |   24 |     0 |          0 |       240 | 10.00 |
+-----------+------+-------+------------+-----------+-------+

4. IO and GT Specific
---------------------

+------------------+------+-------+------------+-----------+-------+
|     Site Type    | Used | Fixed | Prohibited | Available | Util% |
+------------------+------+-------+------------+-----------+-------+
| Bonded IOB       |    2 |     2 |          0 |       210 | <0.01 |
+------------------+------+-------+------------+-----------+-------+
`;

function createMockTclTransport(options?: { failOnScript?: string }): {
  transport: TclSessionTransport;
  scripts: string[];
} {
  let open = true;
  let stdoutCb: ((chunk: string) => void) | null = null;
  let stderrCb: ((chunk: string) => void) | null = null;
  let exitCb: ((code: number | null, signal?: string | null) => void) | null = null;
  const scripts: string[] = [];

  const transport: TclSessionTransport = {
    get isOpen() {
      return open;
    },
    write(data: string) {
      scripts.push(data);
      const okMatch = /__MSX_TCL_OK_(\d+)__/.exec(data);
      const token = okMatch?.[1] ?? "1";
      queueMicrotask(() => {
        if (!open) return;
        if (options?.failOnScript && data.includes(options.failOnScript)) {
          stdoutCb?.(`Vivado% __MSX_TCL_ERR_${token}__:Mock Tcl execution error\n`);
          return;
        }
        let body = "";
        if (data.includes("open_project")) {
          body = "INFO: [Project 1-313] Project opened.\n";
        } else if (data.includes("launch_runs synth_1")) {
          body = "INFO: [Vivado 12-4149] synth_1 complete.\n";
        } else if (data.includes("launch_runs impl_1")) {
          body = "INFO: [Vivado 12-4149] impl_1 complete.\n";
        } else if (data.includes("write_bitstream")) {
          body = "INFO: [Vivado 12-1842] Bitstream written.\n";
        } else {
          body = "tcl_ok\n";
        }
        // Emit in two chunks with Vivado% prompt to verify streaming reassembly
        stdoutCb?.(`Vivado% ${body}`);
        stdoutCb?.(`__MSX_TCL_OK_${token}__\n`);
      });
    },
    close() {
      if (!open) return;
      open = false;
      exitCb?.(0, null);
    },
    onStdout(cb) {
      stdoutCb = cb;
    },
    onStderr(cb) {
      stderrCb = cb;
      void stderrCb;
    },
    onExit(cb) {
      exitCb = cb;
    },
    onError() {},
  };

  return { transport, scripts };
}

describe("VivadoTclSession & Report Parsers Suite", () => {
  it("runs persistent Vivado Tcl workflow: openProject, synth, impl, writeBitstream, evalTcl, close", async () => {
    const mock = createMockTclTransport();
    const session = new VivadoTclSession({ transportFactory: () => mock.transport });

    const openRes = await session.openProject("fpga/top.xpr");
    assert.strictEqual(openRes.ok, true);
    assert.match(openRes.stdout, /Project opened/);
    assert.strictEqual(session.getProjectPath(), "fpga/top.xpr");
    assert.strictEqual(session.isOpen(), true);

    const synthRes = await session.runSynthesis(8);
    assert.strictEqual(synthRes.ok, true);
    assert.match(synthRes.stdout, /synth_1 complete/);
    assert.ok(mock.scripts.some((s) => s.includes("launch_runs synth_1 -jobs 8")));

    const implRes = await session.runImplementation(8);
    assert.strictEqual(implRes.ok, true);
    assert.match(implRes.stdout, /impl_1 complete/);

    const bitRes = await session.writeBitstream("build/top.bit");
    assert.strictEqual(bitRes.ok, true);
    assert.match(bitRes.stdout, /Bitstream written/);

    const customRes = await session.evalTcl("report_timing_summary -no_header");
    assert.strictEqual(customRes.ok, true);
    assert.strictEqual(customRes.stdout, "tcl_ok");

    await session.close();
    assert.strictEqual(session.isOpen(), false);
  });

  it("propagates Tcl errors and supports Quartus commands", async () => {
    const mock = createMockTclTransport({ failOnScript: "bad_proc" });
    const session = new VivadoTclSession({ tool: "quartus", transportFactory: () => mock.transport });

    await session.openProject("proj.qpf");
    assert.ok(mock.scripts[0]!.includes("project_open"));

    await session.runSynthesis();
    assert.ok(mock.scripts[1]!.includes("execute_module -tool syn"));

    await assert.rejects(() => session.evalTcl("bad_proc"), /Mock Tcl execution error/);
    await session.close();
  });

  it("parseVivadoTimingReport extracts WNS/TNS/WHS/THS, failing endpoints, timingMet, and clocks", () => {
    const pass = parseVivadoTimingReport(SAMPLE_TIMING_PASS);
    assert.strictEqual(pass.wnsNs, 1.234);
    assert.strictEqual(pass.tnsNs, 0);
    assert.strictEqual(pass.whsNs, 0.085);
    assert.strictEqual(pass.thsNs, 0);
    assert.strictEqual(pass.wpwsNs, 4.1);
    assert.strictEqual(pass.failingEndpoints, 0);
    assert.strictEqual(pass.totalEndpoints, 1542);
    assert.strictEqual(pass.timingMet, true);
    assert.strictEqual(pass.clocks.length, 2);
    assert.strictEqual(pass.clocks[0]!.name, "sys_clk");
    assert.strictEqual(pass.clocks[0]!.periodNs, 10);
    assert.strictEqual(pass.clocks[0]!.frequencyMhz, 100);
    assert.strictEqual(pass.clocks[0]!.wnsNs, 1.234);
    assert.strictEqual(pass.clocks[1]!.name, "axi_clk");
    assert.strictEqual(pass.clocks[1]!.wnsNs, 0.412);

    const fail = parseVivadoTimingReport(SAMPLE_TIMING_FAIL);
    assert.strictEqual(fail.wnsNs, -0.452);
    assert.strictEqual(fail.tnsNs, -12.34);
    assert.strictEqual(fail.whsNs, 0.031);
    assert.strictEqual(fail.wpwsNs, null);
    assert.strictEqual(fail.failingEndpoints, 18);
    assert.strictEqual(fail.timingMet, false);
  });

  it("parseVivadoUtilizationReport extracts lut, ff, bram, dsp, and io usage", () => {
    const util = parseVivadoUtilizationReport(SAMPLE_UTILIZATION);
    assert.deepStrictEqual(util.lut, { used: 4120, available: 63400, pct: 6.5 });
    assert.deepStrictEqual(util.ff, { used: 6250, available: 126800, pct: 4.93 });
    assert.deepStrictEqual(util.bram, { used: 16, available: 135, pct: 11.85 });
    assert.deepStrictEqual(util.dsp, { used: 24, available: 240, pct: 10 });
    assert.strictEqual(util.io.used, 2);
    assert.strictEqual(util.io.available, 210);
    assert.ok(util.io.pct > 0 && util.io.pct < 0.01);
  });
});
