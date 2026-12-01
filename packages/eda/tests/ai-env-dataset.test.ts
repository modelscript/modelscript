// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { resolve } from "node:path";
import { describe, it } from "node:test";
import {
  ChipDesignEnv,
  RTL_BENCHMARKS,
  generateTrainingDataset,
  generateTrainingDatasetAsync,
  getRtlBenchmark,
  listRtlBenchmarkIds,
  loadArlet6502Benchmark,
  type ChipObservation,
} from "../src/ai/index.js";
import { TapeoutIncrementalSession } from "../src/incremental/index.js";

describe("AI Training Corpus, ChipDesignEnv RL Environment & Trajectory Dataset", () => {
  it("synthesizes all 10 RTL benchmarks and Arlet 6502 cleanly with passing LEC and 0 DRC errors", () => {
    const expectedIds = [
      "counter8",
      "alu16",
      "fifo_sync",
      "uart_tx",
      "spi_master",
      "crc32",
      "mac_pe",
      "fsm_arbiter",
      "riscv_mini_alu",
      "shift_reg_lfsr",
    ];
    assert.deepEqual(listRtlBenchmarkIds(), expectedIds);
    assert.equal(RTL_BENCHMARKS.length, 10);

    const session = new TapeoutIncrementalSession();
    try {
      for (const id of expectedIds) {
        const spec = getRtlBenchmark(id);
        const res = session.run({
          rtlSource: spec.rtlSource,
          extraSources: spec.extraSources,
          topModule: spec.topModule,
          clockPeriodNs: spec.defaultClockPeriodNs,
          verifyLec: true,
        });
        const synthErrors = res.tapeout.synthesisDiagnostics.filter((d) => d.severity === "error");
        assert.equal(synthErrors.length, 0, `${id} had synthesis errors: ${JSON.stringify(synthErrors)}`);
        assert.ok(res.tapeout.netlist.cells.length > 0, `${id} synthesized 0 cells`);
        assert.equal(res.tapeout.lec?.equivalent, true, `${id} failed COI LEC: ${res.tapeout.lec?.summary}`);
        assert.equal(res.tapeout.drcDiagnostics.length, 0, `${id} had DRC errors`);
        assert.equal(res.tapeout.routing.fallbackNetCount, 0, `${id} had fallback nets`);
      }

      const cpu6502 = loadArlet6502Benchmark();
      assert.equal(cpu6502.id, "arlet_6502");
      assert.equal(cpu6502.topModule, "cpu");
      assert.equal(cpu6502.extraSources?.length, 1);
      const res6502 = session.run({
        rtlSource: cpu6502.rtlSource,
        extraSources: cpu6502.extraSources,
        topModule: cpu6502.topModule,
        clockPeriodNs: cpu6502.defaultClockPeriodNs,
        verifyLec: true,
      });
      const synthErr6502 = res6502.tapeout.synthesisDiagnostics.filter((d) => d.severity === "error");
      assert.equal(synthErr6502.length, 0);
      assert.equal(res6502.tapeout.lec?.equivalent, true);
      assert.equal(res6502.tapeout.drcDiagnostics.length, 0);
      assert.ok(res6502.tapeout.netlist.cells.length > 100, "Expected Arlet 6502 to synthesize >100 cells");
    } finally {
      session.dispose();
    }
  });

  it("supports Gym reset, all 8 action types, spatial/graph observations, and checkpoint/restore", () => {
    const env = new ChipDesignEnv({ gridResolution: 8, maxSteps: 10 });
    try {
      const obs0 = env.reset({
        benchmarkId: "alu16",
        utilization: 0.6,
        aspectRatio: 1.0,
        clockPeriodNs: 4.0,
        gridResolution: 8,
      });

      const n = obs0.hypergraph.numNodes;
      assert.ok(n > 10, `Expected alu16 > 10 nodes, got ${n}`);
      assert.equal(obs0.hypergraph.nodeFeatureShape[0], n);
      assert.equal(obs0.hypergraph.nodeFeatureShape[1], 10);
      assert.equal(obs0.hypergraph.nodeFeatures.length, n * 10);
      assert.equal(obs0.hypergraph.edgeIndexShape[0], 2);
      assert.equal(obs0.hypergraph.edgeIndex.length, obs0.hypergraph.numEdges * 2);
      assert.equal(obs0.hypergraph.cellNames.length, n);

      assert.deepEqual(obs0.placementShape, [n, 4]);
      assert.equal(obs0.placementMatrix.length, n * 4);
      assert.equal(obs0.placementMatrixDb.length, n * 4);

      assert.equal(obs0.gridResolution, 8);
      assert.deepEqual(obs0.heatmapShape, [8, 8]);
      assert.equal(obs0.congestionHeatmap.length, 64);
      assert.equal(obs0.drcHeatmap.length, 64);
      assert.equal(obs0.thermalHeatmap.length, 64);

      assert.ok(Number.isFinite(obs0.timing.wnsNs));
      assert.ok(Number.isFinite(obs0.timing.tnsNs));
      assert.ok(obs0.timing.criticalPathDelayNs > 0);
      assert.ok(obs0.timing.estimatedPowerMw > 0);
      assert.ok(obs0.ppa.wirelengthDb > 0);
      assert.ok(obs0.ppa.dieAreaUm2 > 0);
      assert.equal(obs0.ppa.drcErrors, 0);
      assert.equal(obs0.ppa.lvsEquivalent, true);
      assert.equal(obs0.ppa.fallbackNets, 0);

      // Checkpoint before branching search
      const ckptRoot = env.checkpoint();

      // Exercise floorplan / placer / tech / clock actions
      const s1 = env.step({ type: "set_utilization", value: 0.78 });
      assert.equal(s1.done, false);
      assert.equal(s1.observation.config.utilization, 0.78);
      assert.ok(s1.observation.ppa.dieAreaUm2 <= obs0.ppa.dieAreaUm2);

      const s2 = env.step({ type: "set_aspect_ratio", value: 1.5 });
      assert.equal(s2.observation.config.aspectRatio, 1.5);

      const s3 = env.step({ type: "set_placer_mode", mode: "electrostatic" });
      assert.equal(s3.observation.config.placerMode, "electrostatic");

      const s4 = env.step({ type: "set_tech_profile", profile: "classic" });
      assert.equal(s4.observation.config.techProfile, "classic");

      const s5 = env.step({ type: "set_clock_period", ns: 3.0 });
      assert.equal(s5.info.executionMode, "sta-only");
      assert.equal(s5.observation.timing.clockPeriodNs, 3.0);

      // Exercise cell-level move_cell & swap_cells with zero overlaps
      const s6 = env.step({ type: "move_cell", cellIndex: 0, dxSites: 2, dyRows: 1 });
      assert.equal(s6.info.overlapCount, 0);
      assert.equal(s6.observation.ppa.drcErrors, 0);

      const s7 = env.step({ type: "swap_cells", cellA: 0, cellB: Math.min(1, n - 1) });
      assert.equal(s7.info.overlapCount, 0);
      assert.equal(s7.observation.ppa.drcErrors, 0);

      const s8 = env.step({ type: "noop" });
      assert.equal(s8.info.executionMode, "cache-hit");
      assert.equal(s8.observation.step, 8);

      // Restore checkpoint and verify exact rollback
      const restored = env.restore(ckptRoot);
      assert.equal(restored.step, 0);
      assert.equal(restored.config.utilization, 0.6);
      assert.equal(restored.config.aspectRatio, 1.0);
      assert.equal(restored.ppa.dieAreaUm2, obs0.ppa.dieAreaUm2);
      assert.deepEqual(Array.from(restored.placementMatrixDb), Array.from(obs0.placementMatrixDb));

      // Verify episode termination (`done = true` at maxSteps)
      const shortEnv = new ChipDesignEnv({ maxSteps: 2 });
      try {
        shortEnv.reset({ benchmarkId: "counter8" });
        const step1 = shortEnv.step({ type: "noop" });
        assert.equal(step1.done, false);
        const step2 = shortEnv.step({ type: "noop" });
        assert.equal(step2.done, true);
      } finally {
        shortEnv.dispose();
      }
    } finally {
      env.dispose();
    }
  });

  it("enforces anti-reward-hacking masking for internal violations, clock inflation, and async oracleHook", async () => {
    const env = new ChipDesignEnv();
    try {
      const baseObs = env.reset({ benchmarkId: "counter8", clockPeriodNs: 2.5 });

      // Construct a synthetic improved-PPA observation (smaller wirelength & area) WITH violations
      const makeModifiedObs = (patch: Partial<ChipObservation["ppa"]>, clkNs?: number): ChipObservation => ({
        ...baseObs,
        step: 1,
        timing: {
          ...baseObs.timing,
          clockPeriodNs: clkNs ?? baseObs.timing.clockPeriodNs,
          wnsNs: clkNs !== undefined ? clkNs - baseObs.timing.criticalPathDelayNs : baseObs.timing.wnsNs,
        },
        ppa: {
          ...baseObs.ppa,
          wirelengthUm: baseObs.ppa.wirelengthUm * 0.7,
          dieAreaUm2: baseObs.ppa.dieAreaUm2 * 0.7,
          ...patch,
        },
      });

      // 1. Clean improvement yields positive reward
      const cleanReward = env.computeReward(baseObs, makeModifiedObs({}), null);
      assert.equal(cleanReward.antiHackingMasked, false);
      assert.equal(cleanReward.signoffClean, true);
      assert.ok(cleanReward.rawPpa > 0);
      assert.equal(cleanReward.maskedPpa, cleanReward.rawPpa);
      assert.ok(cleanReward.total > 0);

      // 2. Internal DRC > 0 masks positive PPA gain and applies strong penalty
      const drcDirty = env.computeReward(baseObs, makeModifiedObs({ drcErrors: 2 }), null);
      assert.equal(drcDirty.antiHackingMasked, true);
      assert.equal(drcDirty.signoffClean, false);
      assert.ok(drcDirty.rawPpa > 0);
      assert.equal(drcDirty.maskedPpa, 0);
      assert.ok(drcDirty.drcPenalty < 0);
      assert.ok(drcDirty.total < 0);

      // 3. LVS failure masks positive PPA gain and applies LVS penalty
      const lvsFail = env.computeReward(baseObs, makeModifiedObs({ lvsEquivalent: false }), null);
      assert.equal(lvsFail.antiHackingMasked, true);
      assert.equal(lvsFail.maskedPpa, 0);
      assert.ok(lvsFail.lvsPenalty <= -10);
      assert.ok(lvsFail.total < 0);

      // 4. Fallback nets > 0 masks positive PPA gain
      const fallbackFail = env.computeReward(baseObs, makeModifiedObs({ fallbackNets: 3 }), null);
      assert.equal(fallbackFail.antiHackingMasked, true);
      assert.equal(fallbackFail.maskedPpa, 0);
      assert.ok(fallbackFail.fallbackPenalty < 0);
      assert.ok(fallbackFail.total < 0);

      // 5. Clock period relaxation does NOT yield free timing reward
      const clkStep = env.step({ type: "set_clock_period", ns: 50.0 });
      assert.ok(
        clkStep.rewardBreakdown.timingTerm <= 0,
        "Relaxing clock period must not produce positive timing reward",
      );

      // 6. Async oracleHook (Magic/KLayout/Netgen/OpenSTA) integration via stepAsync
      let hookCalls = 0;
      const oracleEnv = new ChipDesignEnv({
        oracleHook: async (ctx) => {
          hookCalls += 1;
          assert.ok(ctx.gdsBytes.byteLength > 0);
          return {
            tier: "full-signoff",
            magicDrcErrors: 1,
            klayoutDrcErrors: 2,
            netgenLvsEquivalent: false,
            openStaWnsNs: -0.45,
          };
        },
      });
      try {
        await oracleEnv.resetAsync({ benchmarkId: "fsm_arbiter" });
        const asyncStep = await oracleEnv.stepAsync({ type: "set_utilization", value: 0.72 });
        assert.ok(hookCalls >= 2);
        assert.equal(asyncStep.rewardBreakdown.antiHackingMasked, true);
        assert.equal(asyncStep.rewardBreakdown.signoffClean, false);
        assert.ok(asyncStep.rewardBreakdown.oraclePenalty < 0);
        assert.ok(asyncStep.reward < 0);
        assert.equal(asyncStep.info.oracle?.netgenLvsEquivalent, false);
      } finally {
        oracleEnv.dispose();
      }
    } finally {
      env.dispose();
    }
  });

  it("generates deterministic multi-PDK JSONL training datasets with split tags and throughput metrics", async () => {
    const outPath = resolve(import.meta.dirname, ".tmp-ai-dataset.jsonl");
    try {
      const commonOpts = {
        benchmarks: ["counter8", "uart_tx", "fsm_arbiter", "shift_reg_lfsr"],
        episodes: 6,
        stepsPerEpisode: 4,
        seed: 1337,
        pdkIds: ["cleanroom-180", "sky130A", "gf180mcuD", "ihp-sg13g2"],
        gridResolution: 8,
        splitRatios: { train: 0.65, val: 0.2, test: 0.15 },
      };

      const runA = generateTrainingDataset({ ...commonOpts, outputPath: outPath });
      const runB = generateTrainingDataset(commonOpts);

      assert.equal(runA.jsonl, runB.jsonl, "Seeded dataset generation must be byte-for-byte deterministic");
      assert.equal(runA.summary.totalEpisodes, 6);
      assert.equal(runA.summary.totalSteps, 24);
      assert.equal(runA.summary.totalRecords, 24);
      assert.ok(runA.summary.splits.train > 0);
      assert.ok(runA.summary.splits.val > 0);
      assert.ok(runA.summary.splits.test > 0);
      assert.ok(runA.summary.pdksUsed.length >= 2);
      assert.ok(runA.summary.benchmarksUsed.length === 4);
      assert.ok(
        runA.summary.signoffCleanRate >= 0.9,
        `Expected >=0.9 signoffCleanRate, got ${runA.summary.signoffCleanRate}`,
      );
      assert.ok(runA.throughput.stepsPerSec > 0);
      assert.ok(runA.throughput.elapsedMs > 0);

      assert.equal(existsSync(outPath), true);
      const diskLines = readFileSync(outPath, "utf8").trim().split("\n");
      assert.equal(diskLines.length, 24);

      const parsedFirst = JSON.parse(diskLines[0]!);
      assert.equal(typeof parsedFirst.episodeId, "number");
      assert.ok(["train", "val", "test"].includes(parsedFirst.split));
      assert.ok(Array.isArray(parsedFirst.graph.nodeFeatures));
      assert.ok(Array.isArray(parsedFirst.graph.edgeIndex));
      assert.ok(Array.isArray(parsedFirst.placement.matrix));
      assert.equal(parsedFirst.grid.congestionHeatmap.length, 64);
      assert.equal(parsedFirst.grid.drcHeatmap.length, 64);
      assert.equal(typeof parsedFirst.ppa.wirelengthDb, "number");
      assert.equal(typeof parsedFirst.drc.errors, "number");
      assert.equal(typeof parsedFirst.lvs.equivalent, "boolean");

      // Also verify async dataset generator with oracleHook
      const asyncRun = await generateTrainingDatasetAsync({
        benchmarks: ["counter8", "spi_master"],
        episodes: 2,
        stepsPerEpisode: 2,
        seed: 7,
        oracleHook: async () => ({
          tier: "opensta",
          magicDrcErrors: 0,
          klayoutDrcErrors: 0,
          netgenLvsEquivalent: true,
        }),
      });
      assert.equal(asyncRun.summary.totalRecords, 4);
      assert.equal(asyncRun.summary.signoffCleanRate, 1);
    } finally {
      rmSync(outPath, { force: true });
    }
  });
});
