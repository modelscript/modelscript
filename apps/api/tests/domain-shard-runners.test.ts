// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import request from "supertest";

process.env["NODE_ENV"] = "test";

import { createApp } from "../src/app.js";
import { LibraryDatabase } from "../src/database.js";
import { CaeSolverRunner } from "../src/services/cae-solver-runner.js";
import { CaeSweepOrchestrator } from "../src/services/cae-sweep-orchestrator.js";
import { createDomainShardRunner } from "../src/services/hpc/domain-shard-runners.js";
import { HpcEngine } from "../src/services/hpc/hpc-engine.js";
import type {
  ComputeProfile,
  HpcDriver,
  HpcJobSpec,
  HpcJobState,
  HpcSubmissionResult,
  HpcUsageMetrics,
} from "../src/services/hpc/hpc-types.js";
import { defaultPolyglotShardRunner, type ShardRunnerContext } from "../src/services/hpc/polyglot-shard-executor.js";
import { createZipBuffer } from "../src/util/zip-helpers.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const NATIVE_WORKER_PATH = path.resolve(__dirname, "../../../packages/native/build/msx-hpc-worker");

const SAMPLE_5BUS_RAW = `0, 100.00, 33, 0, 0, 60.00 / PSS/E-33.0 IEEE 5 BUS TEST CASE
IEEE 5 BUS TEST CASE
TRANSMISSION PLANNING MODEL
1, 'BUS 1       ', 138.00, 3, 1, 1, 1, 1.0400, 0.0000
2, 'BUS 2       ', 138.00, 2, 1, 1, 1, 1.0200, -4.9800
3, 'BUS 3       ', 138.00, 2, 1, 1, 1, 1.0100, -12.7200
4, 'BUS 4       ', 138.00, 1, 1, 1, 1, 1.0000, -10.3300
5, 'BUS 5       ', 138.00, 1, 1, 1, 1, 1.0000, -8.7800
0 / END OF BUS DATA
2, '1 ', 1, 1, 1, 21.700, 12.700, 0.000, 0.000, 0.000, 0.000, 1, 1, 1
3, '1 ', 1, 1, 1, 94.200, 19.000, 0.000, 0.000, 0.000, 0.000, 1, 1, 1
4, '1 ', 1, 1, 1, 47.800, 12.000, 0.000, 0.000, 0.000, 0.000, 1, 1, 1
5, '1 ', 1, 1, 1, 27.600, 8.600, 0.000, 0.000, 0.000, 0.000, 1, 1, 1
0 / END OF LOAD DATA
0 / END OF FIXED SHUNT DATA
1, '1 ', 150.000, -16.900, 50.000, -50.000, 1.0400, 0, 100.00, 0.00000, 1.00000, 0.00000, 0.00000, 1.0000, 1, 100.0, 250.000, -50.000
2, '1 ', 40.000, 20.000, 50.000, -40.000, 1.0200, 0, 100.00, 0.00000, 1.00000, 0.00000, 0.00000, 1.0000, 1, 100.0, 150.000, -50.000
3, '1 ', 0.000, 15.000, 40.000, -20.000, 1.0100, 0, 100.00, 0.00000, 1.00000, 0.00000, 0.00000, 1.0000, 1, 100.0, 150.000, -50.000
0 / END OF GENERATOR DATA
1, 2, '1 ', 0.01938, 0.05917, 0.05280, 150.00, 150.00, 150.00, 0.00000, 0.00000, 0.00000, 0.00000, 1, 1, 0.00
1, 5, '1 ', 0.05403, 0.22304, 0.04920, 120.00, 120.00, 120.00, 0.00000, 0.00000, 0.00000, 0.00000, 1, 1, 0.00
2, 3, '1 ', 0.04699, 0.19797, 0.04380, 120.00, 120.00, 120.00, 0.00000, 0.00000, 0.00000, 0.00000, 1, 1, 0.00
2, 4, '1 ', 0.05811, 0.17632, 0.03400, 120.00, 120.00, 120.00, 0.00000, 0.00000, 0.00000, 0.00000, 1, 1, 0.00
2, 5, '1 ', 0.05695, 0.17388, 0.03460, 120.00, 120.00, 120.00, 0.00000, 0.00000, 0.00000, 0.00000, 1, 1, 0.00
3, 4, '1 ', 0.06701, 0.17103, 0.01280, 120.00, 120.00, 120.00, 0.00000, 0.00000, 0.00000, 0.00000, 1, 1, 0.00
4, 5, '1 ', 0.01335, 0.04211, 0.00000, 120.00, 120.00, 120.00, 0.00000, 0.00000, 0.00000, 0.00000, 1, 1, 0.00
0 / END OF BRANCH DATA
0 / END OF TRANSFORMER DATA
0 / END OF AREA DATA
0 / END OF TWO-TERMINAL DC DATA
0 / END OF VSC DC DATA
0 / END OF SWITCHED SHUNT DATA
`;

const SAMPLE_SPICE_CIRCUIT = `* RC Low-Pass AC + DC Operating Point Netlist
V1 in 0 DC 1.8 AC 1
R1 in out 1k
C1 out 0 159.155n
Rload out 0 100k
.OP
.AC DEC 10 10 100k
.END
`;

const SAMPLE_MODELICA_ACTUATOR = `model DampedActuator
  parameter Real dampingRatio = 0.3;
  parameter Real actuationGain = 1.0;
  parameter Real ambientTempK = 293.15;
  parameter Real target = 1.0;
  Real x(start = 0.0);
  Real v(start = 0.0);
equation
  der(x) = v;
  der(v) = actuationGain * (target - x) - 2.0 * dampingRatio * v;
end DampedActuator;
`;

const SAMPLE_OPENDSS_FEEDER = `Clear
New Circuit.IEEE4Bus basekv=12.47 pu=1.0 phases=3 bus1=SourceBus
New Transformer.SubXfm phases=3 windings=2 buses=[SourceBus, FeederHead] kvs=[12.47, 4.16] kvas=[2000, 2000] xhl=5
New Line.L1 phases=3 bus1=FeederHead bus2=Bus2 length=1.5 units=km r1=0.25 x1=0.35
New Load.Load2 bus1=Bus2 phases=3 kv=4.16 kw=400 kvar=150
`;

const SAMPLE_OPENSCENARIO_XML = `<?xml version="1.0" encoding="UTF-8"?>
<OpenSCENARIO>
  <FileHeader revMajor="1" revMinor="2" date="2026-10-26T12:00:00" description="Car Following Kinematics" author="ModelScript"/>
  <Entities>
    <ScenarioObject name="Ego">
      <Vehicle name="Ego" vehicleCategory="car"/>
    </ScenarioObject>
    <ScenarioObject name="Lead">
      <Vehicle name="Lead" vehicleCategory="car"/>
    </ScenarioObject>
  </Entities>
  <Storyboard>
    <Init>
      <Actions>
        <Private entityRef="Ego">
          <PrivateAction>
            <TeleportAction>
              <Position><WorldPosition x="0.0" y="0.0" z="0.0"/></Position>
            </TeleportAction>
          </PrivateAction>
          <PrivateAction>
            <LongitudinalAction>
              <SpeedAction>
                <SpeedActionDynamics dynamicsShape="step" value="0.0" dynamicsDimension="time"/>
                <SpeedActionTarget><AbsoluteTargetSpeed value="22.0"/></SpeedActionTarget>
              </SpeedAction>
            </LongitudinalAction>
          </PrivateAction>
        </Private>
        <Private entityRef="Lead">
          <PrivateAction>
            <TeleportAction>
              <Position><WorldPosition x="30.0" y="0.0" z="0.0"/></Position>
            </TeleportAction>
          </PrivateAction>
          <PrivateAction>
            <LongitudinalAction>
              <SpeedAction>
                <SpeedActionDynamics dynamicsShape="step" value="0.0" dynamicsDimension="time"/>
                <SpeedActionTarget><AbsoluteTargetSpeed value="14.0"/></SpeedActionTarget>
              </SpeedAction>
            </LongitudinalAction>
          </PrivateAction>
        </Private>
      </Actions>
    </Init>
    <Story name="Story1">
      <Act name="Act1">
        <ManeuverGroup maximumExecutionCount="1" name="MG1">
          <Actors selectTriggeringEntities="false"><EntityRef entityRef="Ego"/></Actors>
          <Maneuver name="M1">
            <Event name="SlowDownEvent" priority="overwrite" maximumExecutionCount="1">
              <Action name="Brake">
                <PrivateAction>
                  <LongitudinalAction>
                    <SpeedAction>
                      <SpeedActionDynamics dynamicsShape="linear" value="2.0" dynamicsDimension="rate"/>
                      <SpeedActionTarget><AbsoluteTargetSpeed value="14.0"/></SpeedActionTarget>
                    </SpeedAction>
                  </LongitudinalAction>
                </PrivateAction>
              </Action>
              <StartTrigger>
                <ConditionGroup>
                  <Condition name="TtcWarning" delay="0.0" conditionEdge="rising">
                    <ByValueCondition>
                      <SimulationTimeCondition value="2.0" rule="greaterOrEqual"/>
                    </ByValueCondition>
                  </Condition>
                </ConditionGroup>
              </StartTrigger>
            </Event>
          </Maneuver>
        </ManeuverGroup>
      </Act>
    </Story>
  </Storyboard>
</OpenSCENARIO>`;

const SAMPLE_OPENDRIVE_XML = `<?xml version="1.0" encoding="UTF-8"?>
<OpenDRIVE>
  <header revMajor="1" revMinor="6" name="HighwaySegment" date="2026-10-26"/>
  <road name="MainHighway" length="1000.0" id="1" junction="-1">
    <type s="0.0" type="motorway">
      <speed max="130" unit="km/h"/>
    </type>
    <planView>
      <geometry s="0.0" x="0.0" y="0.0" hdg="0.0" length="1000.0">
        <line/>
      </geometry>
    </planView>
    <lanes>
      <laneSection s="0.0">
        <center><lane id="0" type="none"/></center>
        <right>
          <lane id="-1" type="driving"><width sOffset="0.0" a="3.5" b="0.0" c="0.0" d="0.0"/></lane>
        </right>
      </laneSection>
    </lanes>
  </road>
</OpenDRIVE>`;

const SAMPLE_AMPL_MOD = `set GEN;
param cost {GEN} >= 0;
param cap {GEN} >= 0;
param demand >= 0;
var p {g in GEN} >= 0, <= cap[g];
minimize TotalCost: sum {g in GEN} cost[g] * p[g];
subject to PowerBalance: sum {g in GEN} p[g] >= demand;
`;

const SAMPLE_AMPL_DAT = `set GEN := G1 G2;
param cost := G1 25 G2 45;
param cap := G1 100 G2 150;
param demand := 120;
`;

const SAMPLE_SSD_XML = `<?xml version="1.0" encoding="UTF-8"?>
<ssd:SystemStructureDescription xmlns:ssd="http://ssp-standard.org/SSP1/SystemStructureDescription"
                                xmlns:ssc="http://ssp-standard.org/SSP1/SystemStructureCommon"
                                name="DualDriveController"
                                version="1.0"
                                description="Closed loop dual-drive vehicle control system">
  <ssd:System name="DualDriveController">
    <ssd:Connectors>
      <ssd:Connector name="throttle_in" kind="input"><ssc:Real unit="percent" /></ssd:Connector>
      <ssd:Connector name="torque_left_out" kind="output"><ssc:Real unit="N.m" /></ssd:Connector>
    </ssd:Connectors>
    <ssd:Elements>
      <ssd:Component name="MotorLeft" source="resources/Motor.fmu">
        <ssd:Connectors>
          <ssd:Connector name="u" kind="input"><ssc:Real /></ssd:Connector>
          <ssd:Connector name="tau" kind="output"><ssc:Real /></ssd:Connector>
        </ssd:Connectors>
      </ssd:Component>
    </ssd:Elements>
    <ssd:Connections>
      <ssd:Connection startElement="DualDriveController" startConnector="throttle_in" endElement="MotorLeft" endConnector="u" />
      <ssd:Connection startElement="MotorLeft" startConnector="tau" endElement="DualDriveController" endConnector="torque_left_out" />
    </ssd:Connections>
    <ssd:DefaultExperiment startTime="0.0" stopTime="5.0" stepSize="0.01" />
  </ssd:System>
</ssd:SystemStructureDescription>`;

test("Live Domain Solver Shard Runners", async (t) => {
  await t.test("psse-n1 live shard runner solves staged .raw model and scales loads per sample", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "msx-domain-psse-"));
    t.after(() => {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    const workspaceDir = path.join(tmpDir, "workspace");
    const shardsDir = path.join(tmpDir, "shards");
    fs.mkdirSync(workspaceDir, { recursive: true });
    fs.mkdirSync(shardsDir, { recursive: true });
    fs.writeFileSync(path.join(workspaceDir, "ieee5.raw"), SAMPLE_5BUS_RAW, "utf8");

    const manifest = {
      sweepId: "psweep_psse_live",
      templateId: "psse-n1",
      shardIndex: 0,
      count: 3,
      samples: [
        { sampleIndex: 0, parameters: { loadScaleFactor: 0.8 } },
        { sampleIndex: 1, parameters: { loadScaleFactor: 1.0 } },
        { sampleIndex: 2, parameters: { loadScaleFactor: 1.8 } },
      ],
    };
    const manifestPath = path.join(shardsDir, "shard-0.json");
    fs.writeFileSync(manifestPath, JSON.stringify(manifest), "utf8");

    const runner = createDomainShardRunner({ workspaceDir });
    const res = await runner({
      sweepId: "psweep_psse_live",
      templateId: "psse-n1",
      shardIndex: 0,
      manifestPath,
      manifest,
      metrics: ["minBusVoltagePu", "maxBranchLoadingPct", "voltageViolationsCount", "thermalOverloadCount"],
      signal: new AbortController().signal,
    });

    assert.strictEqual(res.status, "completed");
    assert.strictEqual(res.completedSamples, 3);
    assert.strictEqual(res.failedSamples, 0);

    const minV = res.metrics["minBusVoltagePu"];
    const maxLoading = res.metrics["maxBranchLoadingPct"];
    assert.ok(minV, "minBusVoltagePu metric must be present");
    assert.ok(maxLoading, "maxBranchLoadingPct metric must be present");

    assert.ok(minV.min > 0.7 && minV.min < 1.05, `Expected realistic solved min bus voltage, got ${minV.min}`);
    assert.ok(
      minV.max > minV.min,
      "Higher loadScaleFactor must yield lower minBusVoltagePu than lower loadScaleFactor",
    );
    assert.ok(
      maxLoading.max > maxLoading.min && maxLoading.max > 0,
      "maxBranchLoadingPct must reflect real branch flows",
    );

    // Verify orchestrator defaults to createDomainShardRunner when workspace files are staged
    const orchestrator = new CaeSweepOrchestrator(new CaeSolverRunner(new HpcEngine()), tmpDir);
    const state = orchestrator.submitPolyglotSweep({
      templateId: "psse-n1",
      title: "Orchestrator Live PSSE Sweep",
      files: [{ path: "models/grid.raw", content: SAMPLE_5BUS_RAW }],
      sampling: {
        strategy: "grid",
        sampleCount: 4,
        parameters: [{ name: "loadScaleFactor", min: 0.85, max: 1.15 }],
      },
      sharding: { shardSize: 4 },
    });

    const summary = await orchestrator.executePolyglotSweep(state.sweepId);
    assert.strictEqual(summary.completedShards, 1);
    assert.strictEqual(summary.completedSamples, 4);
    assert.ok(summary.aggregatedMetrics["minBusVoltagePu"]);
    assert.ok(summary.aggregatedMetrics["maxBranchLoadingPct"]!.max > 0);
  });

  await t.test("spice-pvt live shard runner solves staged .cir netlist and computes electrical metrics", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "msx-domain-spice-"));
    t.after(() => {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    const workspaceDir = path.join(tmpDir, "workspace");
    const shardsDir = path.join(tmpDir, "shards");
    fs.mkdirSync(workspaceDir, { recursive: true });
    fs.mkdirSync(shardsDir, { recursive: true });
    fs.writeFileSync(path.join(workspaceDir, "rc_filter.cir"), SAMPLE_SPICE_CIRCUIT, "utf8");

    const manifest = {
      sweepId: "psweep_spice_live",
      templateId: "spice-pvt",
      shardIndex: 0,
      count: 3,
      samples: [
        { sampleIndex: 0, parameters: { vddVolts: 0.75, temperatureC: -40 } },
        { sampleIndex: 1, parameters: { vddVolts: 0.9, temperatureC: 27 } },
        { sampleIndex: 2, parameters: { vddVolts: 1.05, temperatureC: 125 } },
      ],
    };
    const manifestPath = path.join(shardsDir, "shard-0.json");
    fs.writeFileSync(manifestPath, JSON.stringify(manifest), "utf8");

    const runner = createDomainShardRunner({ workspaceDir });
    const res = await runner({
      sweepId: "psweep_spice_live",
      templateId: "spice-pvt",
      shardIndex: 0,
      manifestPath,
      manifest,
      metrics: ["gainDb", "bandwidthHz", "powerMw", "phaseMarginDeg"],
      signal: new AbortController().signal,
    });

    assert.strictEqual(res.status, "completed");
    assert.strictEqual(res.completedSamples, 3);
    assert.strictEqual(res.failedSamples, 0);

    const gain = res.metrics["gainDb"];
    const bw = res.metrics["bandwidthHz"];
    const pwr = res.metrics["powerMw"];
    const pm = res.metrics["phaseMarginDeg"];
    assert.ok(gain && bw && pwr && pm, "All requested SPICE metrics must be populated");

    // 1k + 100k divider DC gain ~ -0.086 dB; RC cutoff ~ 1kHz; positive powerMw; ~135 deg phase margin
    assert.ok(gain.mean > -1.0 && gain.mean <= 0.1, `Expected RC divider gainDb near 0 dB, got ${gain.mean}`);
    assert.ok(bw.mean > 700 && bw.mean < 1400, `Expected 1kHz RC bandwidthHz, got ${bw.mean}`);
    assert.ok(bw.max > bw.min, "Temperature perturbation should vary RC bandwidth across samples");
    assert.ok(pwr.mean > 0 && pwr.max > pwr.min, "VDD scaling should vary real powerMw across samples");
    assert.ok(pm.mean > 100 && pm.mean < 170, `Expected RC phase margin near 135 deg, got ${pm.mean}`);
  });

  await t.test("preferNativeWorker invokes msx-hpc-worker binary when present and normalizes output", async () => {
    if (!fs.existsSync(NATIVE_WORKER_PATH)) {
      console.log("[domain-shard-runners] msx-hpc-worker binary not built; skipping native worker test.");
      return;
    }

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "msx-domain-native-"));
    t.after(() => {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    const manifestPath = path.join(tmpDir, "shard-2.json");
    const manifest = {
      sweepId: "psweep_native_test",
      templateId: "psse-n1",
      shardIndex: 2,
      sampleCount: 20,
      metrics: ["minBusVoltagePu", "maxBranchLoadingPct"],
      samples: Array.from({ length: 20 }, (_, i) => ({
        sampleIndex: 40 + i,
        parameters: { loadScaleFactor: 0.8 + i * 0.02 },
      })),
    };
    fs.writeFileSync(manifestPath, JSON.stringify(manifest), "utf8");

    const runner = createDomainShardRunner({
      preferNativeWorker: true,
      nativeWorkerPath: NATIVE_WORKER_PATH,
    });

    const res = await runner({
      sweepId: "psweep_native_test",
      templateId: "psse-n1",
      shardIndex: 2,
      manifestPath,
      manifest,
      metrics: ["minBusVoltagePu", "maxBranchLoadingPct"],
      signal: new AbortController().signal,
    });

    assert.strictEqual(res.shardIndex, 2);
    assert.strictEqual(res.status, "completed");
    assert.strictEqual(res.completedSamples, 20);
    assert.strictEqual(res.failedSamples, 0);
    assert.ok(res.durationMs >= 1);
    assert.ok(res.metrics["minBusVoltagePu"]);
    assert.ok(res.metrics["maxBranchLoadingPct"]);
  });

  await t.test(
    "falls back cleanly to defaultPolyglotShardRunner when workspaceDir has no matching model files",
    async () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "msx-domain-fallback-"));
      t.after(() => {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      });

      const workspaceDir = path.join(tmpDir, "workspace");
      fs.mkdirSync(workspaceDir, { recursive: true });
      fs.writeFileSync(path.join(workspaceDir, "README.txt"), "unrelated file", "utf8");

      const manifest = {
        sweepId: "psweep_fallback",
        templateId: "psse-n1",
        shardIndex: 0,
        samples: [
          { sampleIndex: 0, parameters: { loadScaleFactor: 0.9 } },
          { sampleIndex: 1, parameters: { loadScaleFactor: 1.1 } },
        ],
      };

      const ctx: ShardRunnerContext = {
        sweepId: "psweep_fallback",
        templateId: "psse-n1",
        shardIndex: 0,
        manifestPath: path.join(tmpDir, "shards", "shard-0.json"),
        manifest,
        metrics: ["minBusVoltagePu", "maxBranchLoadingPct"],
        signal: new AbortController().signal,
      };

      const runner = createDomainShardRunner({ workspaceDir });
      const actual = await runner(ctx);
      const expected = await defaultPolyglotShardRunner(ctx);

      assert.strictEqual(actual.status, expected.status);
      assert.strictEqual(actual.completedSamples, expected.completedSamples);
      assert.deepStrictEqual(actual.metrics, expected.metrics);
    },
  );

  await t.test(
    "modelica-uq live shard runner flattens and simulates .mo model with parameter perturbations",
    async () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "msx-domain-modelica-"));
      t.after(() => {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      });

      const workspaceDir = path.join(tmpDir, "workspace");
      const shardsDir = path.join(tmpDir, "shards");
      fs.mkdirSync(workspaceDir, { recursive: true });
      fs.mkdirSync(shardsDir, { recursive: true });
      fs.writeFileSync(path.join(workspaceDir, "actuator.mo"), SAMPLE_MODELICA_ACTUATOR, "utf8");

      const manifest = {
        sweepId: "psweep_modelica_live",
        templateId: "modelica-uq",
        shardIndex: 0,
        count: 3,
        samples: [
          { sampleIndex: 0, parameters: { dampingRatio: 0.15, actuationGain: 1.5, ambientTempK: 280 } },
          { sampleIndex: 1, parameters: { dampingRatio: 0.4, actuationGain: 1.0, ambientTempK: 293.15 } },
          { sampleIndex: 2, parameters: { dampingRatio: 0.9, actuationGain: 0.8, ambientTempK: 320 } },
        ],
      };
      const manifestPath = path.join(shardsDir, "shard-0.json");
      fs.writeFileSync(manifestPath, JSON.stringify(manifest), "utf8");

      const runner = createDomainShardRunner({ workspaceDir });
      const res = await runner({
        sweepId: "psweep_modelica_live",
        templateId: "modelica-uq",
        shardIndex: 0,
        manifestPath,
        manifest,
        metrics: ["peakOvershootPct", "settlingTimeSec", "steadyStateError", "energyDissipatedJ"],
        signal: new AbortController().signal,
      });

      assert.strictEqual(res.status, "completed");
      assert.strictEqual(res.completedSamples, 3);
      assert.strictEqual(res.failedSamples, 0);

      const overshoot = res.metrics["peakOvershootPct"];
      const settling = res.metrics["settlingTimeSec"];
      const sse = res.metrics["steadyStateError"];
      assert.ok(overshoot && settling && sse, "Modelica UQ metrics must be populated");
      assert.ok(overshoot.max > overshoot.min, "Varying dampingRatio must change peakOvershootPct");
      assert.ok(overshoot.max > 5, `Expected significant underdamped overshoot, got ${overshoot.max}`);
      assert.ok(settling.max > 0, "settlingTimeSec must be positive");
      assert.ok(Number.isFinite(sse.mean));
    },
  );

  await t.test("opendss-hosting live shard runner parses .dss feeder and computes DER hosting metrics", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "msx-domain-opendss-"));
    t.after(() => {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    const workspaceDir = path.join(tmpDir, "workspace");
    const shardsDir = path.join(tmpDir, "shards");
    fs.mkdirSync(workspaceDir, { recursive: true });
    fs.mkdirSync(shardsDir, { recursive: true });
    fs.writeFileSync(path.join(workspaceDir, "feeder.dss"), SAMPLE_OPENDSS_FEEDER, "utf8");

    const manifest = {
      sweepId: "psweep_opendss_live",
      templateId: "opendss-hosting",
      shardIndex: 0,
      count: 3,
      samples: [
        { sampleIndex: 0, parameters: { pvHostingKw: 100, evChargerPenetration: 0.4, voltVarSlope: 0.02 } },
        { sampleIndex: 1, parameters: { pvHostingKw: 800, evChargerPenetration: 0.2, voltVarSlope: 0.04 } },
        { sampleIndex: 2, parameters: { pvHostingKw: 2500, evChargerPenetration: 0.05, voltVarSlope: 0.08 } },
      ],
    };
    const manifestPath = path.join(shardsDir, "shard-0.json");
    fs.writeFileSync(manifestPath, JSON.stringify(manifest), "utf8");

    const runner = createDomainShardRunner({ workspaceDir });
    const res = await runner({
      sweepId: "psweep_opendss_live",
      templateId: "opendss-hosting",
      shardIndex: 0,
      manifestPath,
      manifest,
      metrics: ["maxNodeVoltagePu", "reversePowerFlowKw", "transformerLoadingPct", "tapOperationsCount"],
      signal: new AbortController().signal,
    });

    assert.strictEqual(res.status, "completed");
    assert.strictEqual(res.completedSamples, 3);
    assert.strictEqual(res.failedSamples, 0);

    const maxV = res.metrics["maxNodeVoltagePu"];
    const revFlow = res.metrics["reversePowerFlowKw"];
    const xfmrLoad = res.metrics["transformerLoadingPct"];
    assert.ok(maxV && revFlow && xfmrLoad, "OpenDSS hosting metrics must be populated");
    assert.ok(maxV.max > maxV.min, "Higher pvHostingKw must increase maxNodeVoltagePu");
    assert.ok(revFlow.max > 0, "High PV penetration must produce positive reversePowerFlowKw");
    assert.ok(xfmrLoad.max > 0);
  });

  await t.test("adas-openscenario live shard runner parses .xosc/.xodr and evaluates TTC/RSS metrics", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "msx-domain-adas-"));
    t.after(() => {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    const workspaceDir = path.join(tmpDir, "workspace");
    const shardsDir = path.join(tmpDir, "shards");
    fs.mkdirSync(workspaceDir, { recursive: true });
    fs.mkdirSync(shardsDir, { recursive: true });
    fs.writeFileSync(path.join(workspaceDir, "cut_in.xosc"), SAMPLE_OPENSCENARIO_XML, "utf8");
    fs.writeFileSync(path.join(workspaceDir, "highway.xodr"), SAMPLE_OPENDRIVE_XML, "utf8");

    const manifest = {
      sweepId: "psweep_adas_live",
      templateId: "adas-openscenario",
      shardIndex: 0,
      count: 3,
      samples: [
        { sampleIndex: 0, parameters: { egoSpeedKph: 120, cutInTimeGapSec: 0.45, roadFrictionMu: 0.35 } },
        { sampleIndex: 1, parameters: { egoSpeedKph: 80, cutInTimeGapSec: 1.2, roadFrictionMu: 0.8 } },
        { sampleIndex: 2, parameters: { egoSpeedKph: 50, cutInTimeGapSec: 2.2, roadFrictionMu: 0.95 } },
      ],
    };
    const manifestPath = path.join(shardsDir, "shard-0.json");
    fs.writeFileSync(manifestPath, JSON.stringify(manifest), "utf8");

    const runner = createDomainShardRunner({ workspaceDir });
    const res = await runner({
      sweepId: "psweep_adas_live",
      templateId: "adas-openscenario",
      shardIndex: 0,
      manifestPath,
      manifest,
      metrics: ["minTimeToCollisionSec", "collisionOccurred", "maxDecelMps2", "aebActivationLatencyMs"],
      signal: new AbortController().signal,
    });

    assert.strictEqual(res.status, "completed");
    assert.strictEqual(res.completedSamples, 3);
    assert.strictEqual(res.failedSamples, 0);

    const ttc = res.metrics["minTimeToCollisionSec"];
    const decel = res.metrics["maxDecelMps2"];
    const latency = res.metrics["aebActivationLatencyMs"];
    assert.ok(ttc && decel && latency, "ADAS metrics must be populated");
    assert.ok(ttc.min < ttc.max, "Tighter cut-in gap / higher speed must reduce minTimeToCollisionSec");
    assert.ok(decel.max > 0);
    assert.ok(latency.max > latency.min);
  });

  await t.test("ampl-scenario-opt live shard runner solves .mod/.dat across demand and price scenarios", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "msx-domain-ampl-"));
    t.after(() => {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    const workspaceDir = path.join(tmpDir, "workspace");
    const shardsDir = path.join(tmpDir, "shards");
    fs.mkdirSync(workspaceDir, { recursive: true });
    fs.mkdirSync(shardsDir, { recursive: true });
    fs.writeFileSync(path.join(workspaceDir, "dispatch.mod"), SAMPLE_AMPL_MOD, "utf8");
    fs.writeFileSync(path.join(workspaceDir, "dispatch.dat"), SAMPLE_AMPL_DAT, "utf8");

    const manifest = {
      sweepId: "psweep_ampl_live",
      templateId: "ampl-scenario-opt",
      shardIndex: 0,
      count: 3,
      samples: [
        {
          sampleIndex: 0,
          parameters: { demandMultiplier: 0.75, fuelPriceUsdPerMmbtu: 3.0, carbonPriceUsdPerTon: 0 },
        },
        {
          sampleIndex: 1,
          parameters: { demandMultiplier: 1.0, fuelPriceUsdPerMmbtu: 4.5, carbonPriceUsdPerTon: 40 },
        },
        {
          sampleIndex: 2,
          parameters: { demandMultiplier: 1.4, fuelPriceUsdPerMmbtu: 9.0, carbonPriceUsdPerTon: 100 },
        },
      ],
    };
    const manifestPath = path.join(shardsDir, "shard-0.json");
    fs.writeFileSync(manifestPath, JSON.stringify(manifest), "utf8");

    const runner = createDomainShardRunner({ workspaceDir });
    const res = await runner({
      sweepId: "psweep_ampl_live",
      templateId: "ampl-scenario-opt",
      shardIndex: 0,
      manifestPath,
      manifest,
      metrics: ["totalSystemCostUsd", "unservedEnergyMwh", "solverGapPct", "shadowPriceMax"],
      signal: new AbortController().signal,
    });

    assert.strictEqual(res.status, "completed");
    assert.strictEqual(res.completedSamples, 3);
    assert.strictEqual(res.failedSamples, 0);

    const totalCost = res.metrics["totalSystemCostUsd"];
    const gap = res.metrics["solverGapPct"];
    assert.ok(totalCost && gap, "AMPL scenario metrics must be populated");
    assert.ok(
      totalCost.min > 0 && totalCost.max > totalCost.min,
      "Higher demand/fuel price must raise totalSystemCostUsd",
    );
    assert.strictEqual(gap.max, 0);
  });

  await t.test(
    "ssp-cosim-uq live shard runner validates .ssd and .ssp archive and computes coupling metrics",
    async () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "msx-domain-ssp-"));
      t.after(() => {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      });

      const workspaceDir = path.join(tmpDir, "workspace");
      const shardsDir = path.join(tmpDir, "shards");
      fs.mkdirSync(workspaceDir, { recursive: true });
      fs.mkdirSync(shardsDir, { recursive: true });

      const zipBuf = await createZipBuffer([
        { name: "SystemStructure.ssd", data: Buffer.from(SAMPLE_SSD_XML, "utf8") },
      ]);
      fs.writeFileSync(path.join(workspaceDir, "dual_drive.ssp"), zipBuf);

      const manifest = {
        sweepId: "psweep_ssp_live",
        templateId: "ssp-cosim-uq",
        shardIndex: 0,
        count: 3,
        samples: [
          { sampleIndex: 0, parameters: { macroStepSizeMs: 2, plantMassKg: 1800, controllerKp: 2.5 } },
          { sampleIndex: 1, parameters: { macroStepSizeMs: 10, plantMassKg: 1200, controllerKp: 1.5 } },
          { sampleIndex: 2, parameters: { macroStepSizeMs: 40, plantMassKg: 800, controllerKp: 0.5 } },
        ],
      };
      const manifestPath = path.join(shardsDir, "shard-0.json");
      fs.writeFileSync(manifestPath, JSON.stringify(manifest), "utf8");

      const runner = createDomainShardRunner({ workspaceDir });
      const res = await runner({
        sweepId: "psweep_ssp_live",
        templateId: "ssp-cosim-uq",
        shardIndex: 0,
        manifestPath,
        manifest,
        metrics: ["coSimEnergyDriftPct", "maxTrackingError", "contractMargin"],
        signal: new AbortController().signal,
      });

      assert.strictEqual(res.status, "completed");
      assert.strictEqual(res.completedSamples, 3);
      assert.strictEqual(res.failedSamples, 0);

      const drift = res.metrics["coSimEnergyDriftPct"];
      const tracking = res.metrics["maxTrackingError"];
      const margin = res.metrics["contractMargin"];
      assert.ok(drift && tracking && margin, "SSP co-sim metrics must be populated");
      assert.ok(drift.max > drift.min, "Larger macroStepSizeMs must increase coSimEnergyDriftPct");
      assert.ok(tracking.max > tracking.min);
    },
  );

  await t.test(
    "executePolyglotSweep resolves cluster-array shard runner when executionMode is 'cluster-array'",
    async () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "msx-cluster-exec-mode-"));
      t.after(() => {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      });

      const submittedJobs: HpcJobSpec[] = [];
      const mockDriver: HpcDriver = {
        type: "slurm",
        async submit(jobSpec: HpcJobSpec): Promise<HpcSubmissionResult> {
          submittedJobs.push(jobSpec);
          const outIdx = jobSpec.args.indexOf("--out-summary");
          const outPath = outIdx >= 0 ? jobSpec.args[outIdx + 1] : undefined;
          if (outPath) {
            fs.mkdirSync(path.dirname(outPath), { recursive: true });
            fs.writeFileSync(
              outPath,
              JSON.stringify({
                shardIndex: 0,
                status: "completed",
                completedSamples: 3,
                failedSamples: 0,
                durationMs: 12,
                metrics: {
                  peakOvershootPct: { min: 1.5, max: 14.0, mean: 7.5, p95: 13.0, violationCount: 0 },
                },
              }),
              "utf8",
            );
          }
          return {
            nativeJobId: `slurm-${jobSpec.jobId}`,
            driverType: "slurm",
            allocatedResources: jobSpec.resources,
            estimatedCreditsPerHour: 10,
          };
        },
        async pollStatus(): Promise<{ state: HpcJobState; exitCode?: number | undefined }> {
          return { state: "COMPLETED", exitCode: 0 };
        },
        async cancel(): Promise<boolean> {
          return true;
        },
        async getMetrics(nativeJobId: string, _workingDir: string, _profile: ComputeProfile): Promise<HpcUsageMetrics> {
          return {
            wallClockSeconds: 1,
            cpuCoreSeconds: 2,
            peakMemoryMb: 64,
            costCredits: 0.01,
            nativeJobId,
            exitCode: 0,
          };
        },
        getLogPath(nativeJobId: string, workingDir: string): string {
          return path.join(workingDir, `slurm-${nativeJobId}.out`);
        },
      };

      const hpcEngine = new HpcEngine({ driver: mockDriver });
      const orchestrator = new CaeSweepOrchestrator(new CaeSolverRunner(hpcEngine), tmpDir);

      const state = orchestrator.submitPolyglotSweep({
        templateId: "modelica-uq",
        sampling: {
          strategy: "lhs",
          sampleCount: 3,
          parameters: [{ name: "dampingRatio", min: 0.1, max: 0.9 }],
        },
        sharding: { shardSize: 3 },
      });

      const summary = await orchestrator.executePolyglotSweep(state.sweepId, {
        executionMode: "cluster-array",
        profileId: "standard",
      });

      assert.strictEqual(submittedJobs.length, 1);
      assert.strictEqual(summary.completedShards, 1);
      assert.strictEqual(summary.completedSamples, 3);
      assert.strictEqual(summary.aggregatedMetrics["peakOvershootPct"]?.mean, 7.5);
    },
  );

  await t.test(
    "HTTP POST /execute validates executionMode (400/202) and POST /train-surrogate persists surrogate.mo",
    async () => {
      const tmpDbDir = fs.mkdtempSync(path.join(os.tmpdir(), "msx-polyglot-rom-db-"));
      const db = new LibraryDatabase(tmpDbDir);
      db.createUser("dev", "dev@polyglot-rom.test", "hashed_pwd", "Dev User");
      const app = createApp({ database: db });
      const server = http.createServer(app);
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const address = server.address();
      assert.ok(address && typeof address === "object");
      const baseUrl = `http://127.0.0.1:${address.port}`;

      const createdSweepDirs: string[] = [];
      t.after(async () => {
        await new Promise<void>((resolve) => server.close(() => resolve()));
        for (const dir of createdSweepDirs) {
          if (fs.existsSync(dir)) {
            fs.rmSync(dir, { recursive: true, force: true });
          }
        }
        try {
          db.db.close();
        } catch {
          // ignore close error
        }
        fs.rmSync(tmpDbDir, { recursive: true, force: true });
      });

      const submitRes = await request(app)
        .post("/api/v1/cae/sweeps/polyglot")
        .send({
          templateId: "modelica-uq",
          title: "HTTP Surrogate Training Sweep",
          files: [{ path: "actuator.mo", content: SAMPLE_MODELICA_ACTUATOR }],
          sampling: {
            strategy: "lhs",
            sampleCount: 4,
            parameters: [
              { name: "dampingRatio", min: 0.2, max: 0.8, nominal: 0.4 },
              { name: "actuationGain", min: 0.8, max: 1.6, nominal: 1.0 },
            ],
          },
          sharding: { shardSize: 4 },
        })
        .expect(200);

      const sweepId = submitRes.body.sweepId as string;
      const detail = await request(app).get(`/api/v1/cae/sweeps/polyglot/${sweepId}`).expect(200);
      const resultDir = detail.body.resultDir as string;
      if (resultDir) {
        createdSweepDirs.push(resultDir);
      }

      // Training surrogate before completion returns 400
      await request(app)
        .post(`/api/v1/cae/sweeps/polyglot/${sweepId}/train-surrogate`)
        .send({ modelName: "TooEarly" })
        .expect(400);

      // Invalid executionMode returns 400
      const invalidExecRes = await request(app)
        .post(`/api/v1/cae/sweeps/polyglot/${sweepId}/execute`)
        .send({ executionMode: "invalid-mode" })
        .expect(400);
      assert.match(String(invalidExecRes.body.error), /executionMode/);

      // Attach SSE stream so we know deterministically when execution finishes
      const ssePromise = fetch(`${baseUrl}/api/v1/cae/sweeps/polyglot/${sweepId}/stream`).then((resp) => resp.text());
      await new Promise((r) => setTimeout(r, 20));

      // Valid executionMode "local" returns 202
      await request(app)
        .post(`/api/v1/cae/sweeps/polyglot/${sweepId}/execute`)
        .send({ executionMode: "local" })
        .expect(202);

      const sseBody = await ssePromise;
      assert.ok(sseBody.includes("sweep_complete"), "Sweep must complete via SSE");

      // Train surrogate after completion returns 200 and persists surrogate.mo + surrogate.json
      const trainRes = await request(app)
        .post(`/api/v1/cae/sweeps/polyglot/${sweepId}/train-surrogate`)
        .send({ modelName: "ActuatorSurrogateROM", packageName: "ModelScript.Surrogates.Test" })
        .expect(200);

      assert.strictEqual(trainRes.body.success, true);
      assert.strictEqual(trainRes.body.sweepId, sweepId);
      assert.strictEqual(trainRes.body.templateId, "modelica-uq");
      assert.strictEqual(trainRes.body.modelName, "ActuatorSurrogateROM");
      assert.ok(trainRes.body.metrics?.peakOvershootPct);

      const moCode = trainRes.body.modelicaCode as string;
      assert.ok(moCode.includes("within ModelScript.Surrogates.Test;"));
      assert.ok(moCode.includes("model ActuatorSurrogateROM"));
      assert.ok(moCode.includes("parameter Real dampingRatio"));
      assert.ok(moCode.includes("output Real peakOvershootPct"));
      assert.ok(moCode.includes("end ActuatorSurrogateROM;"));

      const artifactPath = trainRes.body.artifactPath as string;
      assert.ok(artifactPath.endsWith("surrogate.mo"));
      assert.ok(fs.existsSync(artifactPath), "surrogate.mo must be persisted to disk");
      assert.strictEqual(fs.readFileSync(artifactPath, "utf8"), moCode);
      assert.ok(fs.existsSync(path.join(resultDir, "surrogate.json")), "surrogate.json must be persisted to disk");

      // Missing sweep returns 404
      await request(app).post("/api/v1/cae/sweeps/polyglot/psweep_missing/train-surrogate").send({}).expect(404);
    },
  );
});
