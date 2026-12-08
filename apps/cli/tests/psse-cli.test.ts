// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { PsseCommand } from "../src/commands/psse.js";

const IEEE_14_RAW = `0, 100.00, 33, 0, 0, 60.00 / PSS/E-33.0 IEEE 14 BUS TEST CASE
IEEE 14 BUS TEST CASE
TRANSMISSION PLANNING MODEL
1, 'BUS 1       ', 0.6900, 3, 1, 1, 1, 1.0600, 0.0000
2, 'BUS 2       ', 0.6900, 2, 1, 1, 1, 1.0450, -4.9800
3, 'BUS 3       ', 0.6900, 2, 1, 1, 1, 1.0100, -12.7200
4, 'BUS 4       ', 0.6900, 1, 1, 1, 1, 1.0190, -10.3300
5, 'BUS 5       ', 0.6900, 1, 1, 1, 1, 1.0200, -8.7800
0 / END OF BUS DATA
2, '1 ', 1, 1, 1, 21.700, 12.700, 0.000, 0.000, 0.000, 0.000, 1, 1, 1
3, '1 ', 1, 1, 1, 94.200, 19.000, 0.000, 0.000, 0.000, 0.000, 1, 1, 1
4, '1 ', 1, 1, 1, 47.800, -3.900, 0.000, 0.000, 0.000, 0.000, 1, 1, 1
5, '1 ', 1, 1, 1, 7.600, 1.600, 0.000, 0.000, 0.000, 0.000, 1, 1, 1
0 / END OF LOAD DATA
0 / END OF FIXED SHUNT DATA
1, '1 ', 232.400, -16.900, 10.000, -9999.000, 1.0600, 0, 100.00, 0.00000, 1.00000, 0.00000, 0.00000, 1.0000, 1, 100.0, 9999.000, -9999.000
2, '1 ', 40.000, 42.400, 50.000, -40.000, 1.0450, 0, 100.00, 0.00000, 1.00000, 0.00000, 0.00000, 1.0000, 1, 100.0, 9999.000, -9999.000
3, '1 ', 0.000, 23.400, 40.000, 0.000, 1.0100, 0, 100.00, 0.00000, 1.00000, 0.00000, 0.00000, 1.0000, 1, 100.0, 9999.000, -9999.000
0 / END OF GENERATOR DATA
1, 2, '1 ', 0.01938, 0.05917, 0.05280, 100.00, 100.00, 100.00, 0.00000, 0.00000, 0.00000, 0.00000, 1, 1, 0.00
1, 5, '1 ', 0.05403, 0.22304, 0.04920, 100.00, 100.00, 100.00, 0.00000, 0.00000, 0.00000, 0.00000, 1, 1, 0.00
2, 3, '1 ', 0.04699, 0.19797, 0.04380, 100.00, 100.00, 100.00, 0.00000, 0.00000, 0.00000, 0.00000, 1, 1, 0.00
2, 4, '1 ', 0.05811, 0.17632, 0.03400, 100.00, 100.00, 100.00, 0.00000, 0.00000, 0.00000, 0.00000, 1, 1, 0.00
2, 5, '1 ', 0.05695, 0.17388, 0.03460, 100.00, 100.00, 100.00, 0.00000, 0.00000, 0.00000, 0.00000, 1, 1, 0.00
3, 4, '1 ', 0.06701, 0.17103, 0.01280, 100.00, 100.00, 100.00, 0.00000, 0.00000, 0.00000, 0.00000, 1, 1, 0.00
4, 5, '1 ', 0.01335, 0.04211, 0.00000, 100.00, 100.00, 100.00, 0.00000, 0.00000, 0.00000, 0.00000, 1, 1, 0.00
0 / END OF BRANCH DATA
0 / END OF TRANSFORMER DATA
0 / END OF AREA DATA
0 / END OF TWO-TERMINAL DC DATA
0 / END OF VSC DC DATA
0 / END OF SWITCHED SHUNT DATA
`;

test("PSS/E CLI Commands (msx psse inspect, lint, to-dae, to-modelica, solve)", async (t) => {
  const tmpDir = path.resolve(process.cwd(), "data/scratch_psse_cli");
  fs.mkdirSync(tmpDir, { recursive: true });

  const rawFile = path.join(tmpDir, "ieee14.raw");
  fs.writeFileSync(rawFile, IEEE_14_RAW, "utf-8");

  await t.test("msx psse inspect / summary", async () => {
    const logs: string[] = [];
    const origLog = console.log;
    console.log = (...args: unknown[]) => logs.push(args.join(" "));

    try {
      await (PsseCommand.handler as any)({
        action: "inspect",
        files: [rawFile],
      });
      assert.ok(logs.some((l) => l.includes("PSS/E Base Case: IEEE 14 BUS TEST CASE")));
      assert.ok(logs.some((l) => l.includes("Buses:         5")));
      assert.ok(logs.some((l) => l.includes("Generators:    3")));
    } finally {
      console.log = origLog;
    }
  });

  await t.test("msx psse lint", async () => {
    const logs: string[] = [];
    const origLog = console.log;
    console.log = (...args: unknown[]) => logs.push(args.join(" "));

    try {
      await (PsseCommand.handler as any)({
        action: "lint",
        files: [rawFile],
      });
      assert.ok(
        logs.some((l) => l.includes("[psse] Linting")),
        logs.join("\n"),
      );
      assert.ok(!logs.some((l) => l.includes("✖ ERROR")), logs.join("\n"));
    } finally {
      console.log = origLog;
    }
  });

  await t.test("msx psse to-dae", async () => {
    const outDae = path.join(tmpDir, "psse_dae.json");
    await (PsseCommand.handler as any)({
      action: "to-dae",
      files: [rawFile],
      out: outDae,
    });
    assert.ok(fs.existsSync(outDae));
    const meta = JSON.parse(fs.readFileSync(outDae, "utf-8"));
    assert.ok(meta.varCount > 0);
    assert.ok(meta.eqCount > 0);
  });

  await t.test("msx psse to-modelica", async () => {
    const outMo = path.join(tmpDir, "grid.mo");
    await (PsseCommand.handler as any)({
      action: "to-modelica",
      files: [rawFile],
      out: outMo,
    });
    assert.ok(fs.existsSync(outMo));
    const moContent = fs.readFileSync(outMo, "utf-8");
    assert.ok(moContent.includes("model"));
  });

  await t.test("msx psse to-modelica --target=openipsl --dyr", async () => {
    const dyrPath = path.join(tmpDir, "ieee14_openipsl.dyr");
    fs.writeFileSync(
      dyrPath,
      "1 'GENROU' 1 6.00 0.04 0.70 0.05 4.00 0.00 1.80 1.70 0.30 0.55 0.25 0.18 0.10 0.30 /\n",
      "utf-8",
    );
    const outOpenIpsl = path.join(tmpDir, "grid_openipsl.mo");
    await (PsseCommand.handler as any)({
      action: "to-modelica",
      files: [rawFile],
      target: "openipsl",
      dyr: dyrPath,
      out: outOpenIpsl,
    });
    assert.ok(fs.existsSync(outOpenIpsl));
    const moContent = fs.readFileSync(outOpenIpsl, "utf-8");
    assert.ok(moContent.includes("OpenIPSL.Electrical.Machines.PSSE.GENROU"));
  });

  await t.test("msx psse solve", async () => {
    const logs: string[] = [];
    const origLog = console.log;
    console.log = (...args: unknown[]) => logs.push(args.join(" "));

    try {
      await (PsseCommand.handler as any)({
        action: "solve",
        files: [rawFile],
      });
      assert.ok(logs.some((l) => l.includes("Converged in")));
    } finally {
      console.log = origLog;
    }
  });

  await t.test("msx psse verify", async () => {
    const dyrFile = path.join(tmpDir, "ieee14.dyr");
    fs.writeFileSync(
      dyrFile,
      [
        "1 'GENROU' 1 6.00 0.04 0.70 0.05 4.00 0.00 1.80 1.70 0.30 0.55 0.25 0.18 0.00 0.00 /",
        "2 'GENROU' 1 6.50 0.04 0.70 0.05 3.50 0.00 1.80 1.70 0.30 0.55 0.25 0.18 0.00 0.00 /",
        "1 'SEXS' 1 0.10 10.00 100.00 0.05 -5.00 5.00 /",
      ].join("\n"),
      "utf-8",
    );

    const logs: string[] = [];
    const origLog = console.log;
    console.log = (...args: unknown[]) => logs.push(args.join(" "));

    try {
      await (PsseCommand.handler as any)({
        action: "verify",
        files: [rawFile, dyrFile],
        tEnd: 0.2,
        dt: 0.01,
      });
      const output = logs.join("\n");
      assert.ok(output.includes("[psse] Simulated"), `Expected simulation summary, got:\n${output}`);
      assert.ok(output.includes("steps"), `Expected step count in summary, got:\n${output}`);
    } finally {
      console.log = origLog;
    }
  });

  // Cleanup
  fs.rmSync(tmpDir, { recursive: true, force: true });
});
