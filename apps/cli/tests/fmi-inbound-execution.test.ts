// SPDX-License-Identifier: AGPL-3.0-or-later

import { createZip, getHostFmiPlatform } from "@modelscript/exchange";
import {
  evaluateSysmlDefinition,
  parseImplementationBinding,
  parseSysmlDefinitions,
  resolveDefinitionInputs,
  verifySysML2Requirements,
} from "@modelscript/sysml2";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import { runFmiKernel } from "../src/commands/sysml-fmi-runner.js";

/**
 * Builds a minimal valid WebAssembly module exporting:
 *   - wasm_init(): void
 *   - wasm_set_var(vr: i32, val: f64): void  (supports vr 0..3 in globals)
 *   - wasm_get_var(vr: i32): f64
 *   - wasm_do_step(t: f64, dt: f64): void    (v[2] = v[2] + v[0] * v[1] * dt)
 *
 * Variable slots: vr 0 = u, vr 1 = gain, vr 2 = x (state/output).
 */
function buildTinyCoSimWasm(): Uint8Array {
  const encodeSignedLeb128 = (n: number): number[] => {
    const out: number[] = [];
    let more = true;
    let val = n;
    while (more) {
      let byte = val & 0x7f;
      val >>= 7;
      if ((val === 0 && (byte & 0x40) === 0) || (val === -1 && (byte & 0x40) !== 0)) {
        more = false;
      } else {
        byte |= 0x80;
      }
      out.push(byte);
    }
    return out;
  };
  const encodeU32 = (n: number): number[] => {
    const out: number[] = [];
    let val = n >>> 0;
    do {
      let b = val & 0x7f;
      val >>>= 7;
      if (val !== 0) b |= 0x80;
      out.push(b);
    } while (val !== 0);
    return out;
  };
  const encodeStr = (s: string): number[] => {
    const bytes = Array.from(new TextEncoder().encode(s));
    return [...encodeU32(bytes.length), ...bytes];
  };
  const section = (id: number, payload: number[]): number[] => [id, ...encodeU32(payload.length), ...payload];

  // Type section:
  // 0: () -> ()
  // 1: (i32, f64) -> ()
  // 2: (i32) -> f64
  // 3: (f64, f64) -> ()
  const typeSection = section(
    1,
    [4, 0x60, 0, 0, 0x60, 2, 0x7f, 0x7c, 0, 0x60, 1, 0x7f, 1, 0x7c, 0x60, 2, 0x7c, 0x7c, 0],
  );

  // Function section: 4 functions with type indices 0, 1, 2, 3
  const funcSection = section(3, [4, 0, 1, 2, 3]);

  // Global section: 3 mutable f64 globals (vr 0, vr 1, vr 2), initialized to 0.0
  const f64Zero = [0x44, 0, 0, 0, 0, 0, 0, 0, 0, 0x0b];
  const globalSection = section(6, [3, 0x7c, 1, ...f64Zero, 0x7c, 1, ...f64Zero, 0x7c, 1, ...f64Zero]);

  // Export section
  const exportSection = section(7, [
    4,
    ...encodeStr("wasm_init"),
    0x00,
    0,
    ...encodeStr("wasm_set_var"),
    0x00,
    1,
    ...encodeStr("wasm_get_var"),
    0x00,
    2,
    ...encodeStr("wasm_do_step"),
    0x00,
    3,
  ]);

  // Code section bodies
  // fn 0: wasm_init -> nop
  const bodyInit = [0, 0x0b];

  // fn 1: wasm_set_var(vr=local 0, val=local 1)
  const bodySetVar = [
    0,
    0x20,
    0,
    0x41,
    0,
    0x46, // local.get 0 == 0
    0x04,
    0x40,
    0x20,
    1,
    0x24,
    0,
    0x0b, // if -> global.set 0
    0x20,
    0,
    0x41,
    1,
    0x46, // local.get 0 == 1
    0x04,
    0x40,
    0x20,
    1,
    0x24,
    1,
    0x0b, // if -> global.set 1
    0x20,
    0,
    0x41,
    2,
    0x46, // local.get 0 == 2
    0x04,
    0x40,
    0x20,
    1,
    0x24,
    2,
    0x0b, // if -> global.set 2
    0x0b,
  ];

  // fn 2: wasm_get_var(vr=local 0) -> f64
  const bodyGetVar = [
    0, 0x20, 0, 0x41, 0, 0x46, 0x04, 0x40, 0x23, 0, 0x0f, 0x0b, 0x20, 0, 0x41, 1, 0x46, 0x04, 0x40, 0x23, 1, 0x0f, 0x0b,
    0x20, 0, 0x41, 2, 0x46, 0x04, 0x40, 0x23, 2, 0x0f, 0x0b, 0x44, 0, 0, 0, 0, 0, 0, 0, 0, 0x0b,
  ];

  // fn 3: wasm_do_step(t=local 0, dt=local 1): global2 = global2 + global0 * global1 * dt
  const bodyDoStep = [
    0,
    0x23,
    2, // global.get 2
    0x23,
    0, // global.get 0
    0x23,
    1, // global.get 1
    0xa2, // f64.mul
    0x20,
    1, // local.get 1 (dt)
    0xa2, // f64.mul
    0xa0, // f64.add
    0x24,
    2, // global.set 2
    0x0b,
  ];

  void encodeSignedLeb128;
  const encodeBody = (b: number[]): number[] => [...encodeU32(b.length), ...b];
  const codeSection = section(10, [
    4,
    ...encodeBody(bodyInit),
    ...encodeBody(bodySetVar),
    ...encodeBody(bodyGetVar),
    ...encodeBody(bodyDoStep),
  ]);

  return new Uint8Array([
    0x00,
    0x61,
    0x73,
    0x6d, // \0asm
    0x01,
    0x00,
    0x00,
    0x00, // version 1
    ...typeSection,
    ...funcSection,
    ...globalSection,
    ...exportSection,
    ...codeSection,
  ]);
}

test("parseImplementationBinding supports fmi:// URIs and bare *.fmu paths with optional #modelName", () => {
  assert.deepEqual(parseImplementationBinding("fmi://./models/thermal.fmu#ThermalPlant"), {
    scheme: "fmi",
    modulePath: "./models/thermal.fmu",
    exportName: "ThermalPlant",
  });

  assert.deepEqual(parseImplementationBinding("fmi://models/plant.fmu"), {
    scheme: "fmi",
    modulePath: "models/plant.fmu",
    exportName: "run",
  });

  assert.deepEqual(parseImplementationBinding("fmi://models/pkg.fmu#Pkg.SubModel"), {
    scheme: "fmi",
    modulePath: "models/pkg.fmu",
    exportName: "Pkg.SubModel",
  });

  assert.deepEqual(parseImplementationBinding("models/actuator.fmu"), {
    scheme: "fmi",
    modulePath: "models/actuator.fmu",
    exportName: "run",
  });

  assert.deepEqual(parseImplementationBinding("./models/actuator.FMU#ActuatorCS"), {
    scheme: "fmi",
    modulePath: "./models/actuator.FMU",
    exportName: "ActuatorCS",
  });

  assert.deepEqual(parseImplementationBinding('"fmi://./quoted.fmu#QuotedModel"'), {
    scheme: "fmi",
    modulePath: "./quoted.fmu",
    exportName: "QuotedModel",
  });

  // Existing schemes remain unaffected
  assert.deepEqual(parseImplementationBinding("wasm://./assembly/fit.ts#fit"), {
    scheme: "wasm",
    modulePath: "./assembly/fit.ts",
    exportName: "fit",
  });
  assert.deepEqual(parseImplementationBinding("./src/custom.ts#evalFn"), {
    scheme: "ts",
    modulePath: "./src/custom.ts",
    exportName: "evalFn",
  });

  const pkg = parseSysmlDefinitions(`
    package FmiBindingPkg {
      analysis def ThermalCheck {
        attribute implementation = "fmi://./fmus/thermal.fmu#ThermalPlant";
        attribute u = 2.5;
        require constraint { u > 0 }
      }
    }
  `);
  assert.equal(pkg.definitions.length, 1);
  assert.deepEqual(pkg.definitions[0]?.implementation, {
    scheme: "fmi",
    modulePath: "./fmus/thermal.fmu",
    exportName: "ThermalPlant",
  });
});

test("runFmiKernel executes parameter/start-value evaluation on FMU without host native binary and verifies SysML requirements", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sysml-fmi-param-"));
  try {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<fmiModelDescription fmiVersion="2.0" modelName="ThermalPlant" guid="{1234-5678}" numberOfEventIndicators="0">
  <CoSimulation modelIdentifier="ThermalPlant" canHandleVariableCommunicationStepSize="true" />
  <ModelExchange modelIdentifier="ThermalPlant" />
  <DefaultExperiment startTime="0.0" stopTime="2.0" stepSize="0.1" />
  <ModelVariables>
    <ScalarVariable name="u" valueReference="0" causality="input" variability="continuous">
      <Real start="1.0" unit="W" />
    </ScalarVariable>
    <ScalarVariable name="gain" valueReference="1" causality="parameter" variability="fixed">
      <Real start="2.0" />
    </ScalarVariable>
    <ScalarVariable name="tempOut" valueReference="2" causality="output" variability="continuous" initial="exact">
      <Real start="42.5" unit="degC" />
    </ScalarVariable>
    <ScalarVariable name="mode" valueReference="3" causality="parameter" variability="fixed">
      <Integer start="1" />
    </ScalarVariable>
    <ScalarVariable name="safeEnabled" valueReference="4" causality="parameter" variability="fixed">
      <Boolean start="true" />
    </ScalarVariable>
  </ModelVariables>
  <ModelStructure>
    <Outputs>
      <Unknown index="3" />
    </Outputs>
  </ModelStructure>
</fmiModelDescription>`;

    const fmuBytes = createZip(
      new Map<string, Uint8Array>([
        ["modelDescription.xml", new TextEncoder().encode(xml)],
        ["binaries/win64/ThermalPlant.dll", new Uint8Array([0x4d, 0x5a, 0x00])],
      ]),
    );
    const fmuFilePath = path.join(tmpDir, "thermal.fmu");
    fs.writeFileSync(fmuFilePath, fmuBytes);

    const sysmlSrc = `
      package ThermalVerification {
        analysis def ThermalCheck {
          attribute implementation = "fmi://thermal.fmu#ThermalPlant";
          attribute u = 3.5;
          attribute gain = 4.0;
          attribute mode = 2;
          attribute maxTemp = 60.0;
          require constraint { tempOut <= maxTemp and tempOut >= 40.0 }
          require constraint { u == 3.5 and gain == 4.0 and mode == 2 and safeEnabled == true }
        }
      }
    `;
    const pkg = parseSysmlDefinitions(sysmlSrc);
    const def = pkg.definitions[0]!;
    assert.equal(def.implementation?.scheme, "fmi");

    const resolvedInputs = resolveDefinitionInputs(def);
    const kernelResult = await runFmiKernel(
      `${def.implementation!.modulePath}#${def.implementation!.exportName}`,
      {
        definitionName: def.name,
        packageName: pkg.packageName,
        parameters: resolvedInputs,
      },
      { rootDir: tmpDir },
    );

    assert.equal(kernelResult.ok, true);
    assert.equal(kernelResult.kernelId, "ThermalCheck");
    assert.equal(kernelResult.parameters?.["u"], 3.5);
    assert.equal(kernelResult.parameters?.["gain"], 4.0);
    assert.equal(kernelResult.parameters?.["mode"], 2);
    assert.equal(kernelResult.parameters?.["tempOut"], 42.5);
    assert.equal(kernelResult.parameters?.["safeEnabled"], true);
    assert.equal(kernelResult.parameters?.["fmiVersion"], "2.0");
    assert.equal(kernelResult.parameters?.["fmuModelName"], "ThermalPlant");
    assert.equal(kernelResult.parameters?.["fmuExecutionMode"], "parameter-eval");

    assert.ok(kernelResult.diagnostics?.some((d) => d.code === "FMI_ARCHIVE_LOADED"));
    assert.ok(kernelResult.diagnostics?.some((d) => d.code === "FMI_INPUTS_MAPPED"));
    assert.ok(kernelResult.diagnostics?.some((d) => d.code === "FMI_EXECUTION_MODE"));
    assert.ok(kernelResult.artifacts?.some((a) => a.kind === "table"));

    const mergedEnv: Record<string, number | boolean | string> = {
      ...resolvedInputs,
      ...(kernelResult.parameters ?? {}),
    };
    const report = verifySysML2Requirements(
      def.constraintSpecs.map((c, idx) => ({
        name: `${def.name}-${idx + 1}`,
        constraint: c.expression,
        kind: c.kind,
      })),
      mergedEnv,
    );
    assert.equal(report.allSatisfied, true);
    assert.equal(report.satisfiedCount, 2);

    const defEval = evaluateSysmlDefinition(def, mergedEnv);
    assert.equal(defEval.passed, true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("runFmiKernel executes embedded JS co-simulation (resources/model.js) over [startTime, stopTime] and satisfies requirements", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sysml-fmi-js-"));
  try {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<fmiModelDescription fmiVersion="2.0" modelName="FirstOrderPlant" guid="{abcd-ef01}" numberOfEventIndicators="0">
  <CoSimulation modelIdentifier="FirstOrderPlant" canHandleVariableCommunicationStepSize="true" />
  <DefaultExperiment startTime="0.0" stopTime="1.0" stepSize="0.1" />
  <ModelVariables>
    <ScalarVariable name="u" valueReference="0" causality="input" variability="continuous">
      <Real start="1.0" />
    </ScalarVariable>
    <ScalarVariable name="gain" valueReference="1" causality="parameter" variability="fixed">
      <Real start="1.0" />
    </ScalarVariable>
    <ScalarVariable name="x" valueReference="2" causality="local" variability="continuous" initial="exact">
      <Real start="0.0" />
    </ScalarVariable>
    <ScalarVariable name="der(x)" valueReference="3" causality="local" variability="continuous">
      <Real derivative="3" />
    </ScalarVariable>
    <ScalarVariable name="y" valueReference="4" causality="output" variability="continuous">
      <Real start="0.0" />
    </ScalarVariable>
  </ModelVariables>
  <ModelStructure>
    <Outputs>
      <Unknown index="5" />
    </Outputs>
    <Derivatives>
      <Unknown index="4" />
    </Derivatives>
  </ModelStructure>
</fmiModelDescription>`;

    // First-order lag: dx/dt = gain * u - x, y = x
    const modelJs = `
class FmuModel {
  constructor() {
    this.vars = new Float64Array(6);
    this.time = 0.0;
    this.vars[0] = 1.0;
    this.vars[1] = 1.0;
    this.vars[2] = 0.0;
  }
  getDerivatives() {
    this.vars[3] = this.vars[1] * this.vars[0] - this.vars[2];
    this.vars[4] = this.vars[2];
  }
  doStep(t, dt) {
    const nSub = 10;
    const h = dt / nSub;
    for (let i = 0; i < nSub; i++) {
      this.time = t + i * h;
      this.getDerivatives();
      this.vars[2] = this.vars[2] + h * this.vars[3];
    }
    this.time = t + dt;
    this.getDerivatives();
  }
}
`;

    const fmuBytes = createZip(
      new Map<string, Uint8Array>([
        ["modelDescription.xml", new TextEncoder().encode(xml)],
        ["resources/model.js", new TextEncoder().encode(modelJs)],
      ]),
    );
    const fmuPath = path.join(tmpDir, "first-order.fmu");
    fs.writeFileSync(fmuPath, fmuBytes);

    // Steady-state target = gain * u = 3.0 * 2.0 = 6.0; at t=1.0, x(1) ~= 6*(1 - e^-1) ~= 3.79
    const result = await runFmiKernel(fmuPath, {
      definitionName: "FirstOrderVerification",
      scalarInputs: { u: 2.0 },
      attributes: { gain: 3.0 },
    });

    assert.equal(result.ok, true);
    assert.equal(result.parameters?.["fmuExecutionMode"], "js-cosim");
    assert.equal(result.parameters?.["fmuSteps"], 10);
    const yFinal = Number(result.parameters?.["y"]);
    assert.ok(yFinal > 3.7 && yFinal < 3.9, `Expected y(1.0) near 3.79, got ${yFinal}`);

    const trajectory = result.artifacts?.find((a) => a.kind === "timeseries");
    assert.ok(trajectory && trajectory.kind === "timeseries");
    assert.equal(trajectory.series[0]?.x.length, 11);

    const reqReport = verifySysML2Requirements(
      [
        {
          name: "StepResponseReach",
          constraint: "y >= 3.7 and y <= 4.0 and u == 2.0",
          kind: "require",
        },
      ],
      result.parameters ?? {},
    );
    assert.equal(reqReport.allSatisfied, true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("runFmiKernel executes embedded WASM co-simulation (binaries/wasm32/model.wasm) and enforces path confinement", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sysml-fmi-wasm-"));
  try {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<fmiModelDescription fmiVersion="3.0" modelName="WasmIntegrator" instantiationToken="{wasm-3000}">
  <CoSimulation modelIdentifier="WasmIntegrator" />
  <DefaultExperiment startTime="0.0" stopTime="2.0" stepSize="0.5" />
  <ModelVariables>
    <Float64 name="u" valueReference="0" causality="input" variability="continuous" start="1.0" />
    <Float64 name="gain" valueReference="1" causality="parameter" variability="fixed" start="1.0" />
    <Float64 name="x" valueReference="2" causality="output" variability="continuous" start="1.0" />
  </ModelVariables>
  <ModelStructure>
    <Output valueReference="2" />
  </ModelStructure>
</fmiModelDescription>`;

    const wasmBytes = buildTinyCoSimWasm();
    const fmuBytes = createZip(
      new Map<string, Uint8Array>([
        ["modelDescription.xml", new TextEncoder().encode(xml)],
        ["binaries/wasm32/WasmIntegrator.wasm", wasmBytes],
      ]),
    );
    fs.writeFileSync(path.join(tmpDir, "integrator.fmu"), fmuBytes);

    // x(0) = 1.0, dx/dt = u * gain = 2.0 * 3.0 = 6.0 -> x(2.0) = 1.0 + 6.0 * 2.0 = 13.0
    const res = await runFmiKernel(
      "fmi://./integrator.fmu#WasmIntegrator",
      {
        definitionName: "WasmPlantCheck",
        parameters: { u: 2.0, gain: 3.0 },
      },
      { rootDir: tmpDir },
    );

    assert.equal(res.ok, true);
    assert.equal(res.parameters?.["fmiVersion"], "3.0");
    assert.equal(res.parameters?.["fmuExecutionMode"], "wasm-cosim");
    assert.equal(res.parameters?.["fmuSteps"], 4);
    assert.equal(res.parameters?.["x"], 13.0);

    const reqReport = verifySysML2Requirements(
      [{ name: "IntegratorBound", constraint: "x == 13.0", kind: "assert" }],
      res.parameters ?? {},
    );
    assert.equal(reqReport.allSatisfied, true);

    await assert.rejects(() => runFmiKernel("../outside.fmu", {}, { rootDir: tmpDir }), /Path traversal rejected/);
    await assert.rejects(() => runFmiKernel("missing.fmu", {}, { rootDir: tmpDir }), /FMU archive not found/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

function detectCCompiler(): string | null {
  for (const candidate of ["cc", "gcc"]) {
    const res = spawnSync(candidate, ["--version"], { encoding: "utf8" });
    if (!res.error && res.status === 0) {
      return candidate;
    }
  }
  return null;
}

const detectedCCompiler = detectCCompiler();

test(
  "runFmiKernel executes compiled native host C FMI 2.0/3.0 co-simulation binary over [0, 1] and falls back cleanly on corrupt binary",
  { skip: detectedCCompiler ? false : "No C compiler (cc/gcc) available in environment" },
  async () => {
    const cc = detectedCCompiler!;
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sysml-fmi-native-"));
    try {
      // ── 1. FMI 2.0 native shared library ──
      const fmi2Plat = getHostFmiPlatform("2.0");
      const fmi2CSource = `
#include <stdlib.h>
#include <string.h>

typedef unsigned int fmi2ValueReference;
typedef double fmi2Real;
typedef int fmi2Integer;
typedef int fmi2Boolean;
typedef const char* fmi2String;
typedef void* fmi2Component;
typedef int fmi2Status;
typedef int fmi2Type;

typedef struct {
  double u;
  double gain;
  double x;
  int stepCount;
} PlantState;

fmi2Component fmi2Instantiate(
  fmi2String instanceName, fmi2Type fmuType, fmi2String fmuGUID,
  fmi2String fmuResourceLocation, const void* functions,
  fmi2Boolean visible, fmi2Boolean loggingOn
) {
  (void)instanceName; (void)fmuType; (void)fmuResourceLocation;
  (void)functions; (void)visible; (void)loggingOn;
  if (!fmuGUID || strcmp(fmuGUID, "{native-fmi2-test}") != 0) return NULL;
  PlantState* s = (PlantState*)calloc(1, sizeof(PlantState));
  if (!s) return NULL;
  s->u = 1.0;
  s->gain = 2.0;
  s->x = 0.5;
  s->stepCount = 0;
  return (fmi2Component)s;
}

fmi2Status fmi2SetupExperiment(fmi2Component c, fmi2Boolean tolDef, fmi2Real tol, fmi2Real tStart, fmi2Boolean stopDef, fmi2Real tStop) {
  (void)c; (void)tolDef; (void)tol; (void)tStart; (void)stopDef; (void)tStop;
  return 0;
}
fmi2Status fmi2EnterInitializationMode(fmi2Component c) { (void)c; return 0; }
fmi2Status fmi2ExitInitializationMode(fmi2Component c) { (void)c; return 0; }

fmi2Status fmi2SetReal(fmi2Component c, const fmi2ValueReference* vr, size_t nvr, const fmi2Real* val) {
  PlantState* s = (PlantState*)c;
  for (size_t i = 0; i < nvr; i++) {
    if (vr[i] == 0) s->u = val[i];
    else if (vr[i] == 1) s->gain = val[i];
    else if (vr[i] == 2) s->x = val[i];
  }
  return 0;
}

fmi2Status fmi2GetReal(fmi2Component c, const fmi2ValueReference* vr, size_t nvr, fmi2Real* val) {
  PlantState* s = (PlantState*)c;
  for (size_t i = 0; i < nvr; i++) {
    if (vr[i] == 0) val[i] = s->u;
    else if (vr[i] == 1) val[i] = s->gain;
    else if (vr[i] == 2) val[i] = s->x;
    else val[i] = 0.0;
  }
  return 0;
}

fmi2Status fmi2SetInteger(fmi2Component c, const fmi2ValueReference* vr, size_t nvr, const fmi2Integer* val) {
  PlantState* s = (PlantState*)c;
  for (size_t i = 0; i < nvr; i++) {
    if (vr[i] == 3) s->stepCount = val[i];
  }
  return 0;
}

fmi2Status fmi2GetInteger(fmi2Component c, const fmi2ValueReference* vr, size_t nvr, fmi2Integer* val) {
  PlantState* s = (PlantState*)c;
  for (size_t i = 0; i < nvr; i++) {
    if (vr[i] == 3) val[i] = s->stepCount;
    else val[i] = 0;
  }
  return 0;
}

fmi2Status fmi2DoStep(fmi2Component c, fmi2Real t, fmi2Real dt, fmi2Boolean noSet) {
  (void)t; (void)noSet;
  PlantState* s = (PlantState*)c;
  s->x += s->u * s->gain * dt;
  s->stepCount += 1;
  return 0;
}

fmi2Status fmi2Terminate(fmi2Component c) { (void)c; return 0; }
void fmi2FreeInstance(fmi2Component c) { free(c); }
`;

      const fmi2CPath = path.join(tmpDir, "NativeGainPlant.c");
      const fmi2BinPath = path.join(tmpDir, `NativeGainPlant${fmi2Plat.ext}`);
      fs.writeFileSync(fmi2CPath, fmi2CSource, "utf8");
      const compileRes2 = spawnSync(
        cc,
        process.platform === "win32"
          ? ["-shared", "-O2", fmi2CPath, "-o", fmi2BinPath]
          : ["-shared", "-fPIC", "-O2", fmi2CPath, "-o", fmi2BinPath],
        { encoding: "utf8" },
      );
      assert.equal(
        compileRes2.status,
        0,
        `Failed to compile FMI 2.0 shared library: ${compileRes2.stderr || compileRes2.stdout}`,
      );

      const xml2 = `<?xml version="1.0" encoding="UTF-8"?>
<fmiModelDescription fmiVersion="2.0" modelName="NativeGainPlant" guid="{native-fmi2-test}" numberOfEventIndicators="0">
  <CoSimulation modelIdentifier="NativeGainPlant" canHandleVariableCommunicationStepSize="true" />
  <DefaultExperiment startTime="0.0" stopTime="1.0" stepSize="0.1" />
  <ModelVariables>
    <ScalarVariable name="u" valueReference="0" causality="input" variability="continuous">
      <Real start="1.0" />
    </ScalarVariable>
    <ScalarVariable name="gain" valueReference="1" causality="parameter" variability="fixed">
      <Real start="2.0" />
    </ScalarVariable>
    <ScalarVariable name="x" valueReference="2" causality="output" variability="continuous" initial="exact">
      <Real start="0.5" />
    </ScalarVariable>
    <ScalarVariable name="stepCount" valueReference="3" causality="output" variability="discrete">
      <Integer start="0" />
    </ScalarVariable>
  </ModelVariables>
  <ModelStructure>
    <Outputs>
      <Unknown index="3" />
      <Unknown index="4" />
    </Outputs>
  </ModelStructure>
</fmiModelDescription>`;

      const fmu2Bytes = createZip(
        new Map<string, Uint8Array>([
          ["modelDescription.xml", new TextEncoder().encode(xml2)],
          [
            `binaries/${fmi2Plat.platform}/NativeGainPlant${fmi2Plat.ext}`,
            new Uint8Array(fs.readFileSync(fmi2BinPath)),
          ],
          ["resources/config.txt", new TextEncoder().encode("ok\n")],
        ]),
      );
      const fmu2Path = path.join(tmpDir, "native-gain-fmi2.fmu");
      fs.writeFileSync(fmu2Path, fmu2Bytes);

      // x(0) = 0.5, dx/dt = u * gain = 2.5 * 4.0 = 10.0 -> x(1.0) = 10.5 over 10 steps of dt = 0.1
      const res2 = await runFmiKernel(
        "fmi://./native-gain-fmi2.fmu#NativeGainPlant",
        {
          definitionName: "NativeGainCheck",
          scalarInputs: { u: 2.5 },
          attributes: { gain: 4.0 },
        },
        { rootDir: tmpDir, startTime: 0.0, stopTime: 1.0, stepSize: 0.1 },
      );

      assert.equal(res2.ok, true);
      assert.equal(res2.parameters?.["fmiVersion"], "2.0");
      assert.equal(res2.parameters?.["fmuExecutionMode"], "native-cosim");
      assert.equal(res2.parameters?.["fmuSteps"], 10);
      assert.equal(res2.parameters?.["stepCount"], 10);
      const xFinal2 = Number(res2.parameters?.["x"]);
      assert.ok(Math.abs(xFinal2 - 10.5) < 1e-9, `Expected x(1.0)=10.5, got ${xFinal2}`);

      const trajectory2 = res2.artifacts?.find((a) => a.kind === "timeseries");
      assert.ok(trajectory2 && trajectory2.kind === "timeseries");
      assert.equal(trajectory2.series[0]?.x.length, 11);

      const reqReport2 = verifySysML2Requirements(
        [
          {
            name: "NativeFmi2Target",
            constraint: "x >= 10.49 and x <= 10.51 and stepCount == 10 and u == 2.5",
            kind: "require",
          },
        ],
        res2.parameters ?? {},
      );
      assert.equal(reqReport2.allSatisfied, true);

      // ── 2. FMI 3.0 native shared library ──
      const fmi3Plat = getHostFmiPlatform("3.0");
      const fmi3CSource = `
#include <stdbool.h>
#include <stddef.h>
#include <stdlib.h>
#include <string.h>

typedef unsigned int fmi3ValueReference;
typedef double fmi3Float64;
typedef int fmi3Status;
typedef void* fmi3Instance;

typedef struct {
  double u;
  double x;
} Fmi3State;

fmi3Instance fmi3InstantiateCoSimulation(
  const char* instanceName, const char* instantiationToken, const char* resourcePath,
  bool visible, bool loggingOn, bool eventModeUsed, bool earlyReturnAllowed,
  const fmi3ValueReference* reqVars, size_t nReqVars,
  void* env, void* logCb, void* intCb
) {
  (void)instanceName; (void)resourcePath; (void)visible; (void)loggingOn;
  (void)eventModeUsed; (void)earlyReturnAllowed; (void)reqVars; (void)nReqVars;
  (void)env; (void)logCb; (void)intCb;
  if (!instantiationToken || strcmp(instantiationToken, "{native-fmi3-test}") != 0) return NULL;
  Fmi3State* s = (Fmi3State*)calloc(1, sizeof(Fmi3State));
  if (!s) return NULL;
  s->u = 1.0;
  s->x = 1.0;
  return (fmi3Instance)s;
}

fmi3Status fmi3EnterInitializationMode(fmi3Instance c, bool tolDef, fmi3Float64 tol, fmi3Float64 tStart, bool stopDef, fmi3Float64 tStop) {
  (void)c; (void)tolDef; (void)tol; (void)tStart; (void)stopDef; (void)tStop;
  return 0;
}
fmi3Status fmi3ExitInitializationMode(fmi3Instance c) { (void)c; return 0; }

fmi3Status fmi3SetFloat64(fmi3Instance c, const fmi3ValueReference* vr, size_t nvr, const fmi3Float64* val, size_t nval) {
  (void)nval;
  Fmi3State* s = (Fmi3State*)c;
  for (size_t i = 0; i < nvr; i++) {
    if (vr[i] == 0) s->u = val[i];
    else if (vr[i] == 1) s->x = val[i];
  }
  return 0;
}

fmi3Status fmi3GetFloat64(fmi3Instance c, const fmi3ValueReference* vr, size_t nvr, fmi3Float64* val, size_t nval) {
  (void)nval;
  Fmi3State* s = (Fmi3State*)c;
  for (size_t i = 0; i < nvr; i++) {
    if (vr[i] == 0) val[i] = s->u;
    else if (vr[i] == 1) val[i] = s->x;
    else val[i] = 0.0;
  }
  return 0;
}

fmi3Status fmi3DoStep(
  fmi3Instance c, fmi3Float64 t, fmi3Float64 dt, bool noSet,
  bool* evNeeded, bool* termSim, bool* earlyRet, fmi3Float64* lastT
) {
  (void)noSet;
  Fmi3State* s = (Fmi3State*)c;
  s->x += s->u * dt;
  if (evNeeded) *evNeeded = false;
  if (termSim) *termSim = false;
  if (earlyRet) *earlyRet = false;
  if (lastT) *lastT = t + dt;
  return 0;
}

fmi3Status fmi3Terminate(fmi3Instance c) { (void)c; return 0; }
void fmi3FreeInstance(fmi3Instance c) { free(c); }
`;

      const fmi3CPath = path.join(tmpDir, "NativeFmi3Plant.c");
      const fmi3BinPath = path.join(tmpDir, `NativeFmi3Plant${fmi3Plat.ext}`);
      fs.writeFileSync(fmi3CPath, fmi3CSource, "utf8");
      const compileRes3 = spawnSync(
        cc,
        process.platform === "win32"
          ? ["-shared", "-O2", fmi3CPath, "-o", fmi3BinPath]
          : ["-shared", "-fPIC", "-O2", fmi3CPath, "-o", fmi3BinPath],
        { encoding: "utf8" },
      );
      assert.equal(
        compileRes3.status,
        0,
        `Failed to compile FMI 3.0 shared library: ${compileRes3.stderr || compileRes3.stdout}`,
      );

      const xml3 = `<?xml version="1.0" encoding="UTF-8"?>
<fmiModelDescription fmiVersion="3.0" modelName="NativeFmi3Plant" instantiationToken="{native-fmi3-test}">
  <CoSimulation modelIdentifier="NativeFmi3Plant" />
  <DefaultExperiment startTime="0.0" stopTime="1.0" stepSize="0.2" />
  <ModelVariables>
    <Float64 name="u" valueReference="0" causality="input" variability="continuous" start="1.0" />
    <Float64 name="x" valueReference="1" causality="output" variability="continuous" start="1.0" />
  </ModelVariables>
  <ModelStructure>
    <Output valueReference="1" />
  </ModelStructure>
</fmiModelDescription>`;

      const fmu3Bytes = createZip(
        new Map<string, Uint8Array>([
          ["modelDescription.xml", new TextEncoder().encode(xml3)],
          [
            `binaries/${fmi3Plat.platform}/NativeFmi3Plant${fmi3Plat.ext}`,
            new Uint8Array(fs.readFileSync(fmi3BinPath)),
          ],
        ]),
      );
      const fmu3Path = path.join(tmpDir, "native-fmi3.fmu");
      fs.writeFileSync(fmu3Path, fmu3Bytes);

      const res3 = await runFmiKernel(
        fmu3Path,
        { definitionName: "NativeFmi3Check", scalarInputs: { u: 3.0 } },
        { rootDir: tmpDir, startTime: 0.0, stopTime: 1.0, stepSize: 0.2 },
      );
      assert.equal(res3.ok, true);
      assert.equal(res3.parameters?.["fmiVersion"], "3.0");
      assert.equal(res3.parameters?.["fmuExecutionMode"], "native-cosim");
      assert.equal(res3.parameters?.["fmuSteps"], 5);
      const xFinal3 = Number(res3.parameters?.["x"]);
      assert.ok(Math.abs(xFinal3 - 4.0) < 1e-9, `Expected x(1.0)=4.0, got ${xFinal3}`);

      // ── 3. Graceful fallback when native binary is corrupt and embedded JS exists ──
      const corruptFmuBytes = createZip(
        new Map<string, Uint8Array>([
          ["modelDescription.xml", new TextEncoder().encode(xml2)],
          [
            `binaries/${fmi2Plat.platform}/NativeGainPlant${fmi2Plat.ext}`,
            new Uint8Array([0x7f, 0x45, 0x4c, 0x46, 0x00]),
          ],
          [
            "resources/model.js",
            new TextEncoder().encode(
              "exports.setInputs = () => {}; exports.doStep = () => {}; exports.getOutputs = () => ({ x: 7.5, stepCount: 1 });",
            ),
          ],
        ]),
      );
      const corruptFmuPath = path.join(tmpDir, "corrupt-fallback.fmu");
      fs.writeFileSync(corruptFmuPath, corruptFmuBytes);

      const fallbackRes = await runFmiKernel(
        corruptFmuPath,
        { definitionName: "CorruptFallbackCheck" },
        { rootDir: tmpDir, startTime: 0.0, stopTime: 0.5, stepSize: 0.5 },
      );
      assert.equal(fallbackRes.ok, true);
      assert.equal(fallbackRes.parameters?.["fmuExecutionMode"], "js-cosim");
      assert.equal(fallbackRes.parameters?.["x"], 7.5);
      assert.ok(
        fallbackRes.diagnostics?.some((d) => d.severity === "warning" && d.code.startsWith("FMI_NATIVE_")),
        "Expected warning diagnostic when native shared library fails to load",
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  },
);
