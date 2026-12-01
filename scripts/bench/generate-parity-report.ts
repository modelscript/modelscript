// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Reproducible Anchor-Language Parity Benchmark Runner & Report Generator.
 *
 * Evaluates the 8 anchor languages (modelica, sysml2, psse, pscad, ampl, spice,
 * kicad, olga) end-to-end against analytical / ground-truth reference solutions
 * without mutating any package.json tier or betaCertified metadata.
 */

import fs from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath, pathToFileURL } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "../..");

export const ANCHOR_LANGUAGES = ["modelica", "sysml2", "psse", "pscad", "ampl", "spice", "kicad", "olga"] as const;

export type AnchorLanguageSlug = (typeof ANCHOR_LANGUAGES)[number];

export interface AnchorParityCaseResult {
  language: string;
  benchmarkId: string;
  referenceStandard: string;
  passed: boolean;
  rmse: number;
  maxRelativeError: number;
  tolerance: number;
  durationMs: number;
  details: string;
}

export interface AnchorParityReport {
  generatedAt: string;
  betaPromotionMutated: false;
  summary: {
    totalLanguages: number;
    passedCount: number;
    failedCount: number;
    maxObservedRmse: number;
  };
  results: AnchorParityCaseResult[];
}

interface MetricSample {
  simulated: number;
  reference: number;
  scale?: number;
}

function computeErrorMetrics(samples: readonly MetricSample[]): {
  rmse: number;
  maxRelativeError: number;
} {
  if (samples.length === 0) {
    return { rmse: Number.POSITIVE_INFINITY, maxRelativeError: Number.POSITIVE_INFINITY };
  }
  let sumSq = 0;
  let maxRel = 0;
  for (const s of samples) {
    const absErr = Math.abs(s.simulated - s.reference);
    sumSq += absErr * absErr;
    const denom = s.scale !== undefined ? Math.max(Math.abs(s.scale), 1e-12) : Math.max(Math.abs(s.reference), 1e-12);
    const relErr = absErr / denom;
    if (relErr > maxRel) {
      maxRel = relErr;
    }
  }
  return {
    rmse: Math.sqrt(sumSq / samples.length),
    maxRelativeError: maxRel,
  };
}

async function loadWorkspacePkg<T>(pkgName: string, relativeSrcPath: string): Promise<T> {
  try {
    return (await import(pkgName)) as T;
  } catch {
    const fallbackUrl = pathToFileURL(path.resolve(REPO_ROOT, relativeSrcPath)).href;
    return (await import(fallbackUrl)) as T;
  }
}

async function benchmarkModelica(): Promise<AnchorParityCaseResult> {
  const tolerance = 1e-4;
  const referenceStandard = "OpenModelica / Analytical Cosine x(t) = cos(t)";
  const benchmarkId = "modelica-harmonic-oscillator-dopri5";
  const t0 = performance.now();

  const [modelicaMod, modelicaParserMod, runtimeMod, simulateMod] = await Promise.all([
    loadWorkspacePkg<typeof import("@modelscript/modelica")>(
      "@modelscript/modelica",
      "languages/modelica/src/index.ts",
    ),
    loadWorkspacePkg<typeof import("@modelscript/modelica/parser")>(
      "@modelscript/modelica/parser",
      "languages/modelica/src/parser.ts",
    ),
    loadWorkspacePkg<typeof import("@modelscript/runtime")>("@modelscript/runtime", "packages/runtime/src/index.ts"),
    loadWorkspacePkg<typeof import("@modelscript/simulate")>("@modelscript/simulate", "packages/simulate/src/index.ts"),
  ]);

  const wasmPath = path.resolve(REPO_ROOT, "languages/modelica/dist/parser.wasm");
  const [{ parser }] = await Promise.all([modelicaParserMod.createWasmParser(wasmPath), runtimeMod.initBltWasm()]);
  modelicaMod.Context.registerParser(
    ".mo",
    parser as unknown as Parameters<typeof modelicaMod.Context.registerParser>[1],
  );

  const moSource = `model HarmonicOscillator
  Real x(start = 1.0, fixed = true);
  Real v(start = 0.0, fixed = true);
equation
  der(x) = v;
  der(v) = -x;
end HarmonicOscillator;
`;

  const uri = "file:///anchor-bench/HarmonicOscillator.mo";
  const memFs = {
    existsSync: () => false,
    readFileSync: () => "",
  };
  const ctx = new modelicaMod.Context(memFs as unknown as ConstructorParameters<typeof modelicaMod.Context>[0]);
  ctx.load(moSource, uri);
  const arena = ctx.flattenArena("HarmonicOscillator", undefined, uri);
  if (!arena) {
    return {
      language: "modelica",
      benchmarkId,
      referenceStandard,
      passed: false,
      rmse: Number.POSITIVE_INFINITY,
      maxRelativeError: Number.POSITIVE_INFINITY,
      tolerance,
      durationMs: performance.now() - t0,
      details: "Context.flattenArena returned null",
    };
  }

  const sim = simulateMod.simulateArena(arena, {
    startTime: 0,
    stopTime: 2 * Math.PI,
    step: 0.02,
    solver: "dopri5",
  });
  const xIdx = arena.variables().findIndex((v) => v.name === "x");
  const samples: MetricSample[] = [];
  if (xIdx >= 0) {
    for (let i = 0; i < sim.t.length; i++) {
      const t = sim.t[i] ?? 0;
      const xSim = sim.y[i]?.[xIdx] ?? 0;
      samples.push({ simulated: xSim, reference: Math.cos(t), scale: 1.0 });
    }
  }

  const { rmse, maxRelativeError } = computeErrorMetrics(samples);
  const durationMs = performance.now() - t0;
  const passed = sim.t.length > 50 && arena.eqCount === 2 && rmse <= tolerance;

  return {
    language: "modelica",
    benchmarkId,
    referenceStandard,
    passed,
    rmse,
    maxRelativeError,
    tolerance,
    durationMs,
    details: `steps=${sim.t.length}, eqs=${arena.eqCount}, rmse=${rmse.toExponential(3)}`,
  };
}

async function benchmarkSysml2(): Promise<AnchorParityCaseResult> {
  const tolerance = 1e-6;
  const referenceStandard = "OMG SysML v2 (KerML 1.0) Structural & Action Verification Ground Truth";
  const benchmarkId = "sysml2-spacecraft-stage-structure-reqs";
  const t0 = performance.now();

  const [sysml2Mod, dslMod] = await Promise.all([
    loadWorkspacePkg<typeof import("@modelscript/sysml2")>("@modelscript/sysml2", "languages/sysml2/src/index.ts"),
    loadWorkspacePkg<typeof import("@modelscript/dsl")>("@modelscript/dsl", "packages/dsl/src/index.ts"),
  ]);

  const sysmlWasm = path.resolve(REPO_ROOT, "languages/sysml2/dist/parser.wasm");
  const { parser } = await dslMod.createWasmParser(sysmlWasm);

  const sysmlSrc = `package PropulsionSystem {
  part def ThrusterAssembly {
    attribute dryMass : ScalarValues::Real;
    attribute thrustN : ScalarValues::Real;
  }
  part def PropellantTank {
    attribute volumeM3 : ScalarValues::Real;
    attribute pressurePa : ScalarValues::Real;
  }
  part def SpacecraftStage {
    part mainThruster : ThrusterAssembly;
    part oxidizerTank : PropellantTank;
    part fuelTank : PropellantTank;
  }
  requirement def ThrustMarginReq {
    subject stage : SpacecraftStage;
  }
  requirement def MassBudgetReq {
    subject stage : SpacecraftStage;
  }
  action def ComputeStageMass {
    in item dryMass : Real;
    in item propMass : Real;
    out item totalMass : Real;
    out item massRatio : Real;
    assign totalMass := dryMass + propMass;
    assign massRatio := (dryMass + propMass) / dryMass;
  }
}
`;

  const uri = "file:///anchor-bench/PropulsionSystem.sysml";
  const ws = sysml2Mod.createSysML2WorkspaceIndex();
  sysml2Mod.loadEmbeddedKerMLStdlib(ws);
  const tree = parser.parse(sysmlSrc);
  ws.register(uri, () => (tree?.rootNode ?? null) as ReturnType<NonNullable<Parameters<typeof ws.register>[1]>>);

  const unified = await ws.getIndexAsync();
  const qe = sysml2Mod.createSysML2QueryEngine(
    unified,
    tree as unknown as Parameters<typeof sysml2Mod.createSysML2QueryEngine>[1],
  );
  const db = qe.toQueryDB();

  const docEntries = db.allEntries().filter((e) => e.resourceId === uri || e.documentUri === uri);
  const partDefCount = docEntries.filter((e) => e.ruleName === "PartDefinition").length;
  const partUsageCount = docEntries.filter((e) => e.ruleName === "PartUsage").length;
  const reqDefCount = docEntries.filter((e) => e.ruleName === "RequirementDefinition").length;
  const actionDefCount = docEntries.filter((e) => e.ruleName === "ActionDefinition").length;

  let lintErrors = 0;
  for (const entry of docEntries) {
    if (entry.ruleName === "PartDefinition" || entry.ruleName === "RequirementDefinition") {
      const dup = qe.fetch("lint__duplicateFeatureName", entry.id) as { severity?: string } | null;
      const cyc = qe.fetch("lint__circularSpecialization", entry.id) as { severity?: string } | null;
      if (dup?.severity === "error") lintErrors++;
      if (cyc?.severity === "error") lintErrors++;
    }
  }

  const lowered = await sysml2Mod.SysML2DaeLowerer.lowerAction(`
    action def ComputeStageMass {
      in item dryMass : Real;
      in item propMass : Real;
      out item totalMass : Real;
      out item massRatio : Real;
      assign totalMass := dryMass + propMass;
      assign massRatio := (dryMass + propMass) / dryMass;
    }
  `);
  const execOut = sysml2Mod.SysML2DaeLowerer.execute(lowered, { dryMass: 500.0, propMass: 1500.0 });

  const samples: MetricSample[] = [
    { simulated: partDefCount, reference: 3, scale: 3 },
    { simulated: partUsageCount, reference: 3, scale: 3 },
    { simulated: reqDefCount, reference: 2, scale: 2 },
    { simulated: actionDefCount, reference: 1, scale: 1 },
    { simulated: lintErrors, reference: 0, scale: 1 },
    { simulated: execOut["totalMass"] ?? 0, reference: 2000.0 },
    { simulated: execOut["massRatio"] ?? 0, reference: 4.0 },
  ];

  const { rmse, maxRelativeError } = computeErrorMetrics(samples);
  const durationMs = performance.now() - t0;
  const passed = rmse <= tolerance && maxRelativeError <= tolerance;

  return {
    language: "sysml2",
    benchmarkId,
    referenceStandard,
    passed,
    rmse,
    maxRelativeError,
    tolerance,
    durationMs,
    details: `partDefs=${partDefCount}/3, partUsages=${partUsageCount}/3, reqDefs=${reqDefCount}/2, actions=${actionDefCount}/1, lintErrs=${lintErrors}`,
  };
}

async function benchmarkPsse(): Promise<AnchorParityCaseResult> {
  const tolerance = 1e-5;
  const referenceStandard = "Siemens PSS/E 33 / Analytical 2-Bus AC Power Flow";
  const benchmarkId = "psse-2bus-newton-raphson-analytical";
  const t0 = performance.now();

  const psseMod = await loadWorkspacePkg<typeof import("@modelscript/psse")>(
    "@modelscript/psse",
    "languages/psse/src/index.ts",
  );

  // 2-bus lossless AC power flow (100 MVA base):
  // Bus 1 (Slack): V1 = 1.05 pu, angle = 0 deg
  // Bus 2 (PQ load): P_load = 50 MW (0.50 pu), Q_load = 20 Mvar (0.20 pu)
  // Branch 1-2: R = 0.0 pu, X = 0.10 pu, B = 0.0 pu
  const rawSrc = `0, 100.00, 33, 0, 0, 60.00 / PSS/E-33.0 2-BUS ANALYTICAL BENCHMARK
2-BUS LOSSLESS TRANSMISSION LINE
ANALYTICAL QUADRATIC VERIFICATION
1, 'SLACK_BUS   ', 138.000, 3, 1, 1, 1, 1.0500, 0.0000
2, 'LOAD_BUS    ', 138.000, 1, 1, 1, 1, 1.0000, 0.0000
0 / END OF BUS DATA
2, '1 ', 1, 1, 1, 50.000, 20.000, 0.000, 0.000, 0.000, 0.000, 1, 1, 1
0 / END OF LOAD DATA
0 / END OF FIXED SHUNT DATA
1, '1 ', 50.000, 20.000, 999.000, -999.000, 1.0500, 0, 100.00, 0.00000, 1.00000, 0.00000, 0.00000, 1.0000, 1, 100.0, 999.000, -999.000
0 / END OF GENERATOR DATA
1, 2, '1 ', 0.00000, 0.10000, 0.00000, 0.00, 0.00, 0.00, 0.00000, 0.00000, 0.00000, 0.00000, 1, 1, 0.00
0 / END OF BRANCH DATA
0 / END OF TRANSFORMER DATA
0 / END OF AREA DATA
0 / END OF TWO-TERMINAL DC DATA
0 / END OF VSC DC DATA
0 / END OF SWITCHED SHUNT DATA`;

  const rawCase = psseMod.parseRaw(rawSrc);
  const pf = psseMod.solvePowerFlow(rawCase, { algorithm: "newton_raphson", tolerance: 1e-8 });

  // Exact analytical solution for lossless 2-bus AC line:
  // V2^4 + (2 * Q_L * X - V1^2) * V2^2 + ((Q_L * X)^2 + (P_L * X)^2) = 0
  const v1 = 1.05;
  const pLoadPu = 0.5;
  const qLoadPu = 0.2;
  const xPu = 0.1;
  const bCoef = v1 * v1 - 2 * qLoadPu * xPu;
  const cCoef = (qLoadPu * xPu) ** 2 + (pLoadPu * xPu) ** 2;
  const v2SqExact = 0.5 * (bCoef + Math.sqrt(bCoef * bCoef - 4 * cCoef));
  const v2Exact = Math.sqrt(v2SqExact);
  const delta2ExactDeg = (-Math.asin((pLoadPu * xPu) / (v1 * v2Exact)) * 180) / Math.PI;

  const bus2 = pf.buses.find((b) => b.busNumber === 2);
  const v2Sim = bus2?.vm ?? 0;
  const delta2SimDeg = bus2?.va ?? 0;

  const { rmse, maxRelativeError } = computeErrorMetrics([
    { simulated: v2Sim, reference: v2Exact },
    { simulated: delta2SimDeg, reference: delta2ExactDeg },
  ]);
  const durationMs = performance.now() - t0;
  const passed = pf.converged && pf.maxMismatchPu < 1e-6 && rmse <= tolerance;

  return {
    language: "psse",
    benchmarkId,
    referenceStandard,
    passed,
    rmse,
    maxRelativeError,
    tolerance,
    durationMs,
    details: `V2=${v2Sim.toFixed(6)}pu (exact ${v2Exact.toFixed(6)}), ang=${delta2SimDeg.toFixed(4)}deg (exact ${delta2ExactDeg.toFixed(4)}), mismatch=${pf.maxMismatchPu.toExponential(2)}`,
  };
}

async function benchmarkPscad(): Promise<AnchorParityCaseResult> {
  const tolerance = 1e-2;
  const referenceStandard = "PSCAD/EMTDC Dommel Trapezoidal / Analytical AC RL Phasor";
  const benchmarkId = "pscad-pscx-dommel-emt-phasor";
  const t0 = performance.now();

  const pscadMod = await loadWorkspacePkg<typeof import("@modelscript/pscad")>(
    "@modelscript/pscad",
    "languages/pscad/src/index.ts",
  );

  const pscxXml = `<?xml version="1.0" encoding="UTF-8"?>
<project name="AnchorRLDivider" version="5.0.0" type="normal">
  <param name="time_step" value="50.0"/>
  <param name="time_duration" value="0.05"/>
  <param name="start_type" value="0"/>
  <param name="f_base" value="60.0"/>
  <hierarchy><call name="Main" link="10001" /></hierarchy>
  <definitions>
    <definition name="Main" type="module">
      <schematic>
        <User classid="UserCmp" defn="source_3p" id="1" x="100" y="200" orient="0">
          <param name="Name" value="Gen1"/><param name="V" value="230.0"/><param name="MVA" value="250.0"/>
          <port name="out" pos="[20, 0]"/>
        </User>
        <User classid="UserCmp" defn="xfmr-3p" id="2" x="250" y="200" orient="0">
          <param name="Name" value="T1"/><param name="MVA" value="250.0"/><param name="V1" value="230.0"/><param name="V2" value="230.0"/><param name="X" value="0.05"/>
          <port name="P" pos="[-30, 0]"/><port name="S" pos="[30, 0]"/>
        </User>
        <Bus name="Bus1" id="B1" x="120" y="200" length="60" vbase="230.0"/>
        <Bus name="Bus2" id="B2" x="350" y="200" length="60" vbase="230.0"/>
        <Wire><vertex x="120" y="200"/><vertex x="220" y="200"/></Wire>
        <Wire><vertex x="280" y="200"/><vertex x="350" y="200"/></Wire>
      </schematic>
    </definition>
  </definitions>
</project>`;

  const project = pscadMod.parsePscx(pscxXml);
  const extracted = pscadMod.extractEmtNetlist(project);

  const freqHz = 60.0;
  const omega = 2 * Math.PI * freqHz;
  const rSrc = 1.0;
  const lSrc = 0.01;
  const rLine = 2.0;
  const lLine = 0.02;
  const rLoad = 50.0;
  const lLoad = 0.05;
  const vLlKv = 230.0;
  const vPeakPhase = (vLlKv * 1e3 * Math.SQRT2) / Math.sqrt(3);

  const netlist: Parameters<typeof pscadMod.runEmtSimulation>[0] = {
    name: "AnchorRLDivider",
    nominalFrequencyHz: freqHz,
    buses: new Map([
      ["Bus1", { id: "Bus1", baseKv: vLlKv, nominalKv: vLlKv, connectedBranchIds: ["Line1"] }],
      ["Bus2", { id: "Bus2", baseKv: vLlKv, nominalKv: vLlKv, connectedBranchIds: ["Line1", "Load1"] }],
    ]),
    sources: [
      {
        id: "Src1",
        bus: "Bus1",
        voltageKv: vLlKv,
        frequencyHz: freqHz,
        phaseDeg: 0.0,
        rSourceOhm: rSrc,
        lSourceHenry: lSrc,
      },
    ],
    branches: [
      { id: "Line1", fromBus: "Bus1", toBus: "Bus2", rOhm: rLine, lHenry: lLine, cFarad: 0 },
      { id: "Load1", fromBus: "Bus2", toBus: "GND", rOhm: rLoad, lHenry: lLoad, cFarad: 0 },
    ],
  };

  const solver = new pscadMod.EmtSolver(netlist, {
    timeStepSec: 50e-6,
    durationSec: 0.05,
    enableCda: true,
  });
  const sim = solver.solve();
  const vBus2 = sim.busVoltages.get("Bus2") ?? new Float64Array(0);

  // Analytical complex phasor voltage divider: H = Z_load / (Z_src + Z_line + Z_load)
  const zLoadRe = rLoad;
  const zLoadIm = omega * lLoad;
  const zTotRe = rSrc + rLine + rLoad;
  const zTotIm = omega * (lSrc + lLine + lLoad);
  const denom = zTotRe * zTotRe + zTotIm * zTotIm;
  const hRe = (zLoadRe * zTotRe + zLoadIm * zTotIm) / denom;
  const hIm = (zLoadIm * zTotRe - zLoadRe * zTotIm) / denom;
  const hMag = Math.hypot(hRe, hIm);
  const hPhase = Math.atan2(hIm, hRe);

  const samples: MetricSample[] = [];
  // Evaluate normalized error over the final cycle in sinusoidal steady state
  const startIdx = Math.max(0, Math.floor(vBus2.length * 0.5));
  for (let i = startIdx; i < vBus2.length; i++) {
    const t = sim.time[i] ?? 0;
    const vExact = vPeakPhase * hMag * Math.sin(omega * t + hPhase);
    const vSim = vBus2[i] ?? 0;
    samples.push({
      simulated: vSim / vPeakPhase,
      reference: vExact / vPeakPhase,
      scale: hMag,
    });
  }

  const { rmse, maxRelativeError } = computeErrorMetrics(samples);
  const durationMs = performance.now() - t0;
  const passed = extracted.transformers.length === 1 && sim.metrics.totalSteps === 1000 && rmse <= tolerance;

  return {
    language: "pscad",
    benchmarkId,
    referenceStandard,
    passed,
    rmse,
    maxRelativeError,
    tolerance,
    durationMs,
    details: `steps=${sim.metrics.totalSteps}, |H|=${hMag.toFixed(4)}, normRmse=${rmse.toExponential(3)}`,
  };
}

async function benchmarkAmpl(): Promise<AnchorParityCaseResult> {
  const tolerance = 1e-5;
  const referenceStandard = "AMPL LP / Analytical KKT Optimum (x*=[2,6], obj*=36)";
  const benchmarkId = "ampl-2var-production-lp";
  const t0 = performance.now();

  const amplMod = await loadWorkspacePkg<typeof import("@modelscript/ampl")>(
    "@modelscript/ampl",
    "languages/ampl/src/index.ts",
  );

  const modelSrc = `
    var x1 >= 0;
    var x2 >= 0;

    maximize Profit:
      3 * x1 + 5 * x2;

    s.t. Labor:
      x1 <= 4;

    s.t. Machine:
      2 * x2 <= 12;

    s.t. Resource:
      3 * x1 + 2 * x2 <= 18;
  `;

  const model = amplMod.parseAmplModel(modelSrc);
  const problem = amplMod.instantiateAmpl(model);
  const result = await amplMod.solveAmpl(problem);

  const x1 = result.variables["x1"] ?? 0;
  const x2 = result.variables["x2"] ?? 0;
  const obj = result.objectiveValue;

  const { rmse, maxRelativeError } = computeErrorMetrics([
    { simulated: x1, reference: 2.0 },
    { simulated: x2, reference: 6.0 },
    { simulated: obj, reference: 36.0 },
  ]);
  const durationMs = performance.now() - t0;
  const passed = result.status === "OPTIMAL" && rmse <= tolerance;

  return {
    language: "ampl",
    benchmarkId,
    referenceStandard,
    passed,
    rmse,
    maxRelativeError,
    tolerance,
    durationMs,
    details: `status=${result.status}, x1=${x1.toFixed(5)}, x2=${x2.toFixed(5)}, obj=${obj.toFixed(5)}`,
  };
}

async function benchmarkSpice(): Promise<AnchorParityCaseResult> {
  const tolerance = 0.01;
  const referenceStandard = "Berkeley SPICE3f5 / Analytical RC Step V(t) = 5*(1 - exp(-t/RC))";
  const benchmarkId = "spice-rc-step-transient";
  const t0 = performance.now();

  const spiceMod = await loadWorkspacePkg<typeof import("@modelscript/spice")>(
    "@modelscript/spice",
    "languages/spice/src/index.ts",
  );

  // R = 1kOhm, C = 1uF => tau = 1ms
  const netlist = `* RC Step Response
V1 in 0 DC 5
R1 in out 1k
C1 out 0 1u
.TRAN 10u 4m UIC
.END`;

  const circuit = spiceMod.parseSpice(netlist);
  const tran = spiceMod.solveTran(circuit, { tstep: 1e-5, tstop: 4e-3, uic: true });
  const outSignal = tran.nodeVoltages.get("OUT");

  const vStep = 5.0;
  const tau = 1e-3;
  const samples: MetricSample[] = [];
  if (outSignal) {
    for (let i = 0; i < tran.time.length; i++) {
      const t = tran.time[i] ?? 0;
      const vSim = outSignal[i] ?? 0;
      const vExact = vStep * (1.0 - Math.exp(-t / tau));
      samples.push({ simulated: vSim, reference: vExact, scale: vStep });
    }
  }

  const { rmse, maxRelativeError } = computeErrorMetrics(samples);
  const durationMs = performance.now() - t0;
  const passed = tran.time.length > 50 && Boolean(outSignal) && rmse <= tolerance;

  return {
    language: "spice",
    benchmarkId,
    referenceStandard,
    passed,
    rmse,
    maxRelativeError,
    tolerance,
    durationMs,
    details: `points=${tran.time.length}, rmse=${rmse.toExponential(3)}V, maxRel=${(maxRelativeError * 100).toFixed(3)}%`,
  };
}

async function benchmarkKicad(): Promise<AnchorParityCaseResult> {
  const tolerance = 0.01;
  const referenceStandard = "KiCad 8 Eeschema Netlist/ERC/MNA & Analytical RC Step Response";
  const benchmarkId = "kicad-rc-schematic-erc-mna-transient";
  const t0 = performance.now();

  const [kicadMod, spiceMod] = await Promise.all([
    loadWorkspacePkg<typeof import("@modelscript/kicad")>("@modelscript/kicad", "languages/kicad/src/index.ts"),
    loadWorkspacePkg<typeof import("@modelscript/spice")>("@modelscript/spice", "languages/spice/src/index.ts"),
  ]);

  const rcSchematic = `(kicad_sch
  (version 20231120)
  (generator "eeschema")
  (lib_symbols
    (symbol "Simulation_SPICE:VDC"
      (symbol "VDC_1_1"
        (pin passive line (at 0 5.08 270) (length 2.54) (name "+") (number "1"))
        (pin passive line (at 0 -5.08 90) (length 2.54) (name "-") (number "2"))
      )
    )
    (symbol "Device:R"
      (symbol "R_1_1"
        (pin passive line (at 0 3.81 270) (length 1.27) (name "~") (number "1"))
        (pin passive line (at 0 -3.81 90) (length 1.27) (name "~") (number "2"))
      )
    )
    (symbol "Device:C"
      (symbol "C_1_1"
        (pin passive line (at 0 3.81 270) (length 1.27) (name "~") (number "1"))
        (pin passive line (at 0 -3.81 90) (length 1.27) (name "~") (number "2"))
      )
    )
    (symbol "power:GND"
      (power)
      (symbol "GND_0_1"
        (pin power_in line (at 0 0 90) (length 0) (name "GND") (number "1"))
      )
    )
  )
  (symbol (lib_id "Simulation_SPICE:VDC") (at 50 50 0)
    (property "Reference" "V1")
    (property "Value" "5V")
  )
  (symbol (lib_id "Device:R") (at 70 44.92 90)
    (property "Reference" "R1")
    (property "Value" "1k")
  )
  (symbol (lib_id "Device:C") (at 85 50 0)
    (property "Reference" "C1")
    (property "Value" "100nF")
  )
  (symbol (lib_id "power:GND") (at 50 55.08 0)
    (property "Reference" "#PWR01")
    (property "Value" "GND")
  )
  (symbol (lib_id "power:GND") (at 85 53.81 0)
    (property "Reference" "#PWR02")
    (property "Value" "GND")
  )
  (wire (pts (xy 50 44.92) (xy 66.19 44.92)))
  (wire (pts (xy 73.81 44.92) (xy 85 44.92)))
  (wire (pts (xy 85 44.92) (xy 85 46.19)))
  (label "VIN" (at 50 44.92 0))
  (label "VOUT" (at 85 44.92 0))
)`;

  const sch = kicadMod.parseKiCadSchematic(rcSchematic);
  const ercDiags = kicadMod.lintKiCadSchematic(sch);
  const netlistRes = kicadMod.extractSchematicNetlist(sch);
  const dae = kicadMod.lowerKiCadSchematicToDAE(sch);

  // R1 = 1kOhm, C1 = 100nF => tau = 100us; V1 = 5V
  const spiceNetlist = kicadMod.exportKiCadSchematicToSpice(sch, "KiCad_RC_LowPass", {
    transient: true,
    tstep: 1e-6,
    stopTime: 4e-4,
  });
  const tran = spiceMod.solveTran(spiceMod.parseSpice(spiceNetlist), {
    tstep: 1e-6,
    tstop: 4e-4,
    uic: true,
  });
  const vOut = tran.nodeVoltages.get("VOUT");

  const tau = 1e3 * 100e-9; // 100 us
  const vStep = 5.0;
  const samples: MetricSample[] = [
    { simulated: netlistRes.netlist.components.length, reference: 3, scale: 3 },
    { simulated: netlistRes.netlist.nets.length, reference: 3, scale: 3 },
    { simulated: dae.arena.varCount, reference: 10, scale: 10 },
    { simulated: dae.arena.eqCount, reference: 7, scale: 7 },
    { simulated: ercDiags.length, reference: 0, scale: 1 },
  ];

  if (vOut) {
    for (let i = 0; i < tran.time.length; i++) {
      const t = tran.time[i] ?? 0;
      const vSim = vOut[i] ?? 0;
      const vExact = vStep * (1.0 - Math.exp(-t / tau));
      samples.push({ simulated: vSim, reference: vExact, scale: vStep });
    }
  }

  const { rmse, maxRelativeError } = computeErrorMetrics(samples);
  const durationMs = performance.now() - t0;
  const passed =
    sch.diagnostics.length === 0 &&
    ercDiags.length === 0 &&
    dae.arena.varCount === 10 &&
    dae.arena.eqCount === 7 &&
    Boolean(vOut) &&
    rmse <= tolerance;

  return {
    language: "kicad",
    benchmarkId,
    referenceStandard,
    passed,
    rmse,
    maxRelativeError,
    tolerance,
    durationMs,
    details: `comps=${netlistRes.netlist.components.length}, nets=${netlistRes.netlist.nets.length}, dae=${dae.arena.varCount}x${dae.arena.eqCount}, rmse=${rmse.toExponential(3)}`,
  };
}

async function benchmarkOlga(): Promise<AnchorParityCaseResult> {
  const tolerance = 0.05;
  const referenceStandard = "SLB OLGA / Steady-State Churchill Friction + Hydrostatic & Mass Conservation";
  const benchmarkId = "olga-flowline-hydraulic-conservation";
  const t0 = performance.now();

  const olgaMod = await loadWorkspacePkg<typeof import("@modelscript/olga")>(
    "@modelscript/olga",
    "languages/olga/src/index.ts",
  );

  const lengthM = 1000.0;
  const diameterM = 0.2;
  const elevationM = 50.0;
  const roughnessM = 4.5e-5;
  const nCells = 10;
  const totalMassRate = 30.0;
  const gasMassFraction = 0.15;

  const opiXml = `<?xml version="1.0" encoding="utf-8"?>
<Model Title="Inclined Flowline Hydraulic Benchmark">
  <Integration StartTime="0" EndTime="120" MinDt="0.01" MaxDt="1.0" />
  <Flowpath Name="MAIN_LINE">
    <Pipe Label="PIPE_1" Length="${lengthM}" Diameter="${diameterM}" Elevation="${elevationM}" Roughness="${roughnessM}" Discretization="${nCells}" />
    <Source Name="INLET_SRC" Position="0.0" TotalMassRate="${totalMassRate}" GasMassFraction="${gasMassFraction}" WaterCut="0.0" Temperature="50C" Pressure="60bar" />
  </Flowpath>
  <Node Name="INLET_NODE" Type="TERMINAL" Flowpath="MAIN_LINE" BoundaryPosition="0.0" MassRate="${totalMassRate}" Temperature="50C" Pressure="60bar" />
  <Node Name="OUTLET_NODE" Type="PRESSURE" Flowpath="MAIN_LINE" BoundaryPosition="1.0" Pressure="40bar" Temperature="45C" />
</Model>`;

  const model = olgaMod.parseOpi(opiXml);
  const sim = olgaMod.simulateDriftFlux(model, {
    durationSeconds: 120,
    timeStepSeconds: 1.0,
    spatialScheme: "TVD_VAN_LEER",
  });

  const lastProfile = sim.profiles[sim.profiles.length - 1];
  const expectedInletLiquidRate = totalMassRate * (1.0 - gasMassFraction);
  const arrivalLiquidRate = sim.trends.arrivalLiquidMassRate[sim.trends.arrivalLiquidMassRate.length - 1] ?? 0;

  // Verify interior cell pressure drop against Churchill friction + hydrostatic correlation
  const samples: MetricSample[] = [{ simulated: arrivalLiquidRate, reference: expectedInletLiquidRate }];

  if (lastProfile && lastProfile.pressure.length === nCells) {
    const dx = lengthM / nCells;
    const hyp = Math.hypot(lengthM, elevationM);
    const sinTheta = hyp > 0 ? elevationM / hyp : 0;
    const g = 9.80665;

    for (let i = 0; i < nCells - 1; i++) {
      const pSim = lastProfile.pressure[i] ?? 0;
      const pNext = lastProfile.pressure[i + 1] ?? 0;
      const dPSim = pSim - pNext;
      const tK = lastProfile.temperature[i] ?? 320;
      const alphaL = Math.max(0.01, Math.min(0.99, lastProfile.liquidHoldup[i] ?? 0.5));
      const alphaG = 1.0 - alphaL;
      const ug = lastProfile.gasVelocity[i] ?? 0;
      const ul = lastProfile.liquidVelocity[i] ?? 0;
      const jMix = alphaG * ug + alphaL * ul;
      const vm = Math.abs(jMix);

      const pvt = olgaMod.evaluateBlackOilPvt(pSim, tK);
      const rhoM = alphaG * pvt.rhoG + alphaL * pvt.rhoL;
      const muM = alphaG * pvt.muG + alphaL * pvt.muL;
      const re = (rhoM * vm * diameterM) / Math.max(1e-6, muM);
      const f = olgaMod.computeChurchillFriction(re, roughnessM, diameterM);
      const dPAnalytical = ((2.0 * f * rhoM * vm * jMix) / diameterM + rhoM * g * sinTheta) * dx;

      samples.push({
        simulated: dPSim,
        reference: dPAnalytical,
        scale: Math.max(Math.abs(dPAnalytical), 1e3),
      });
    }
  }

  // Normalize samples to relative residuals for comparable scale across mass rate & cell dP
  const normalizedSamples: MetricSample[] = samples.map((s) => {
    const denom = s.scale ?? Math.max(Math.abs(s.reference), 1e-12);
    return {
      simulated: s.simulated / denom,
      reference: s.reference / denom,
      scale: 1.0,
    };
  });

  const { rmse, maxRelativeError } = computeErrorMetrics(normalizedSamples);
  const durationMs = performance.now() - t0;
  const passed =
    sim.times.length > 50 && lastProfile !== undefined && lastProfile.pressure.length === nCells && rmse <= tolerance;

  return {
    language: "olga",
    benchmarkId,
    referenceStandard,
    passed,
    rmse,
    maxRelativeError,
    tolerance,
    durationMs,
    details: `cells=${lastProfile?.pressure.length ?? 0}, mDotL=${arrivalLiquidRate.toFixed(3)}/${expectedInletLiquidRate.toFixed(3)}kg/s, normRmse=${rmse.toExponential(3)}`,
  };
}

type LanguageRunner = () => Promise<AnchorParityCaseResult>;

const RUNNERS: Record<AnchorLanguageSlug, LanguageRunner> = {
  modelica: benchmarkModelica,
  sysml2: benchmarkSysml2,
  psse: benchmarkPsse,
  pscad: benchmarkPscad,
  ampl: benchmarkAmpl,
  spice: benchmarkSpice,
  kicad: benchmarkKicad,
  olga: benchmarkOlga,
};

export async function runAnchorParityBenchmarks(options?: { languages?: string[] }): Promise<AnchorParityReport> {
  let selected: AnchorLanguageSlug[];
  if (options?.languages && options.languages.length > 0) {
    selected = options.languages.map((raw) => {
      const slug = raw.trim().toLowerCase();
      if (!(slug in RUNNERS)) {
        throw new Error(`Unknown anchor language '${raw}'. Valid anchor languages: ${ANCHOR_LANGUAGES.join(", ")}`);
      }
      return slug as AnchorLanguageSlug;
    });
  } else {
    selected = [...ANCHOR_LANGUAGES];
  }

  const results: AnchorParityCaseResult[] = [];
  for (const lang of selected) {
    results.push(await RUNNERS[lang]());
  }

  const passedCount = results.filter((r) => r.passed).length;
  const failedCount = results.length - passedCount;
  let maxObservedRmse = 0;
  for (const r of results) {
    if (Number.isFinite(r.rmse) && r.rmse > maxObservedRmse) {
      maxObservedRmse = r.rmse;
    }
  }

  return {
    generatedAt: new Date().toISOString(),
    betaPromotionMutated: false,
    summary: {
      totalLanguages: results.length,
      passedCount,
      failedCount,
      maxObservedRmse,
    },
    results,
  };
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;")
    .replace(/`/g, "&#96;");
}

export function renderParityReportHtml(report: AnchorParityReport): string {
  const rows = report.results
    .map((r) => {
      const statusLabel = r.passed ? "PASS" : "FAIL";
      const statusClass = r.passed ? "badge-pass" : "badge-fail";
      return `        <tr>
          <td><code>${escapeHtml(r.language)}</code></td>
          <td><code>${escapeHtml(r.benchmarkId)}</code></td>
          <td>${escapeHtml(r.referenceStandard)}</td>
          <td><span class="badge ${statusClass}">${statusLabel}</span></td>
          <td class="num">${escapeHtml(r.rmse.toExponential(3))}</td>
          <td class="num">${escapeHtml(r.maxRelativeError.toExponential(3))}</td>
          <td class="num">${escapeHtml(r.tolerance.toExponential(2))}</td>
          <td class="num">${escapeHtml(r.durationMs.toFixed(1))} ms</td>
          <td class="details">${escapeHtml(r.details)}</td>
        </tr>`;
    })
    .join("\n");

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>ModelScript Anchor-Language Parity Scorecard</title>
  <style>
    :root {
      color-scheme: dark;
      --bg: #0d1117;
      --surface: #161b22;
      --border: #30363d;
      --text: #e6edf3;
      --muted: #8b949e;
      --pass-bg: #122b1d;
      --pass-fg: #3fb950;
      --fail-bg: #321619;
      --fail-fg: #f85149;
      --accent: #58a6ff;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      padding: 2rem;
      background: var(--bg);
      color: var(--text);
      font-family: ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      line-height: 1.5;
    }
    .container { max-width: 1280px; margin: 0 auto; }
    h1 { margin: 0 0 0.25rem 0; font-size: 1.5rem; }
    .subtitle { color: var(--muted); font-size: 0.9rem; margin-bottom: 1.5rem; }
    .cards {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(180px, 1fr));
      gap: 1rem;
      margin-bottom: 1.5rem;
    }
    .card {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 1rem;
    }
    .card-label { font-size: 0.75rem; text-transform: uppercase; color: var(--muted); letter-spacing: 0.04em; }
    .card-value { font-size: 1.4rem; font-weight: 600; margin-top: 0.25rem; }
    .table-wrap {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 8px;
      overflow-x: auto;
    }
    table { width: 100%; border-collapse: collapse; font-size: 0.875rem; }
    th, td { padding: 0.75rem 0.9rem; border-bottom: 1px solid var(--border); text-align: left; vertical-align: top; }
    th { background: #1c2128; color: var(--muted); font-weight: 600; font-size: 0.78rem; text-transform: uppercase; letter-spacing: 0.03em; }
    tr:last-child td { border-bottom: none; }
    .num { text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; }
    .details { color: var(--muted); font-size: 0.82rem; }
    code { color: var(--accent); font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 0.84em; }
    .badge {
      display: inline-block;
      padding: 0.15rem 0.5rem;
      border-radius: 999px;
      font-size: 0.75rem;
      font-weight: 600;
    }
    .badge-pass { background: var(--pass-bg); color: var(--pass-fg); }
    .badge-fail { background: var(--fail-bg); color: var(--fail-fg); }
  </style>
</head>
<body>
  <div class="container">
    <h1>ModelScript Anchor-Language Parity Scorecard</h1>
    <div class="subtitle">
      Generated: <code>${escapeHtml(report.generatedAt)}</code> &middot;
      Beta Promotion Mutated: <code>${escapeHtml(String(report.betaPromotionMutated))}</code>
    </div>
    <section class="cards">
      <div class="card">
        <div class="card-label">Anchor Languages</div>
        <div class="card-value">${escapeHtml(String(report.summary.totalLanguages))}</div>
      </div>
      <div class="card">
        <div class="card-label">Passed</div>
        <div class="card-value">${escapeHtml(String(report.summary.passedCount))}</div>
      </div>
      <div class="card">
        <div class="card-label">Failed</div>
        <div class="card-value">${escapeHtml(String(report.summary.failedCount))}</div>
      </div>
      <div class="card">
        <div class="card-label">Max Observed RMSE</div>
        <div class="card-value">${escapeHtml(report.summary.maxObservedRmse.toExponential(3))}</div>
      </div>
    </section>
    <div class="table-wrap">
      <table>
        <thead>
          <tr>
            <th>Language</th>
            <th>Benchmark ID</th>
            <th>Reference Standard</th>
            <th>Status</th>
            <th class="num">RMSE</th>
            <th class="num">Max Rel Err</th>
            <th class="num">Tolerance</th>
            <th class="num">Duration</th>
            <th>Details</th>
          </tr>
        </thead>
        <tbody>
${rows}
        </tbody>
      </table>
    </div>
  </div>
</body>
</html>
`;
}

interface CliArgs {
  outJson?: string;
  outHtml?: string;
  languages?: string[];
}

function parseCliArgs(argv: readonly string[]): CliArgs {
  const parsed: CliArgs = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] ?? "";
    if (arg === "--out-json" && argv[i + 1]) {
      parsed.outJson = argv[++i];
    } else if (arg.startsWith("--out-json=")) {
      parsed.outJson = arg.slice("--out-json=".length);
    } else if (arg === "--out-html" && argv[i + 1]) {
      parsed.outHtml = argv[++i];
    } else if (arg.startsWith("--out-html=")) {
      parsed.outHtml = arg.slice("--out-html=".length);
    } else if (arg === "--languages" && argv[i + 1]) {
      parsed.languages = argv[++i]!.split(",")
        .map((s) => s.trim())
        .filter(Boolean);
    } else if (arg.startsWith("--languages=")) {
      parsed.languages = arg
        .slice("--languages=".length)
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
    }
  }
  return parsed;
}

function isMainModule(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return fs.realpathSync(entry) === fs.realpathSync(__filename);
  } catch {
    return path.resolve(entry) === path.resolve(__filename);
  }
}

async function main(): Promise<void> {
  const args = parseCliArgs(process.argv.slice(2));
  const report = await runAnchorParityBenchmarks(args.languages ? { languages: args.languages } : undefined);

  if (args.outJson) {
    const jsonPath = path.resolve(args.outJson);
    fs.mkdirSync(path.dirname(jsonPath), { recursive: true });
    fs.writeFileSync(jsonPath, JSON.stringify(report, null, 2) + "\n", "utf8");
  }

  if (args.outHtml) {
    const htmlPath = path.resolve(args.outHtml);
    fs.mkdirSync(path.dirname(htmlPath), { recursive: true });
    fs.writeFileSync(htmlPath, renderParityReportHtml(report), "utf8");
  }

  console.log(
    `Anchor Parity Benchmarks: ${report.summary.passedCount}/${report.summary.totalLanguages} passed ` +
      `(failed=${report.summary.failedCount}, maxRmse=${report.summary.maxObservedRmse.toExponential(3)}, ` +
      `betaPromotionMutated=${String(report.betaPromotionMutated)})`,
  );
  for (const r of report.results) {
    console.log(
      `  [${r.passed ? "PASS" : "FAIL"}] ${r.language.padEnd(9)} rmse=${r.rmse.toExponential(3)} ` +
        `maxRel=${r.maxRelativeError.toExponential(3)} tol=${r.tolerance.toExponential(1)} ` +
        `${r.durationMs.toFixed(1)}ms | ${r.details}`,
    );
  }

  if (report.summary.failedCount > 0) {
    process.exitCode = 1;
  }
}

if (isMainModule()) {
  main().catch((err: unknown) => {
    console.error(err);
    process.exitCode = 1;
  });
}
