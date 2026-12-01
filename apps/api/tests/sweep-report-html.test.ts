// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert";
import test from "node:test";
import type { PolyglotSweepState } from "../src/services/cae-sweep-orchestrator.js";
import type { ReducedSweepSummary } from "../src/services/hpc/polyglot-shard-executor.js";
import { escapeHtml, renderPolyglotSweepReportHtml } from "../src/services/hpc/sweep-report-html.js";

function createSampleState(overrides: Partial<PolyglotSweepState> = {}): PolyglotSweepState {
  return {
    kind: "polyglot",
    sweepId: "psweep_2026_n1_001",
    templateId: "psse-n1",
    domain: "Power Systems (Transmission N-1 Contingency)",
    tier: "1A",
    languages: ["psse", "raw", "dyr"],
    title: "ERCOT N-1 Contingency Sweep",
    strategy: "lhs",
    sampleCount: 1000,
    concurrency: 8,
    recommendedProfile: "high-memory",
    filePaths: ["network.raw"],
    parameters: [
      { name: "loadScaleFactor", min: 0.7, max: 1.35, nominal: 1.0 },
      { name: "windPenetrationPu", min: 0.0, max: 0.85, nominal: 0.35 },
    ],
    shardPlan: {
      totalShards: 4,
      shardSize: 250,
      arrayRange: "0-3",
      arrayThrottle: 4,
    },
    shards: [
      {
        shardIndex: 0,
        startSample: 0,
        endSample: 249,
        count: 250,
        manifestPath: "shards/shard-0.json",
        status: "completed",
        completedSamples: 250,
        failedSamples: 0,
        durationMs: 420,
      },
      {
        shardIndex: 1,
        startSample: 250,
        endSample: 499,
        count: 250,
        manifestPath: "shards/shard-1.json",
        status: "completed",
        completedSamples: 250,
        failedSamples: 0,
        durationMs: 1350,
      },
      {
        shardIndex: 2,
        startSample: 500,
        endSample: 749,
        count: 250,
        manifestPath: "shards/shard-2.json",
        status: "failed",
        completedSamples: 0,
        failedSamples: 250,
        durationMs: 88,
        error: "Solver diverged at bus 412",
      },
      {
        shardIndex: 3,
        startSample: 750,
        endSample: 999,
        count: 250,
        manifestPath: "shards/shard-3.json",
        status: "completed",
        completedSamples: 250,
        failedSamples: 0,
        durationMs: 615,
      },
    ],
    status: "partial_success",
    createdAt: "2026-12-01T10:00:00.000Z",
    completedAt: "2026-12-01T10:02:00.000Z",
    resultDir: "/tmp/sweeps/psweep_2026_n1_001",
    ...overrides,
  };
}

function createSampleSummary(overrides: Partial<ReducedSweepSummary> = {}): ReducedSweepSummary {
  return {
    sweepId: "psweep_2026_n1_001",
    templateId: "psse-n1",
    totalShards: 4,
    completedShards: 3,
    failedShards: 1,
    totalSamples: 1000,
    completedSamples: 750,
    passRate: 0.75,
    aggregatedMetrics: {
      minBusVoltagePu: {
        min: 0.892,
        max: 1.045,
        mean: 0.974,
        p95: 1.031,
        violationCount: 12,
      },
      maxBranchLoadingPct: {
        min: 22.5,
        max: 104.2,
        mean: 64.8,
        p95: 96.4,
        violationCount: 0,
      },
      degenerateFlatMetric: {
        min: 5.0,
        max: 5.0,
        mean: 5.0,
        p95: 5.0,
        violationCount: 0,
      },
    },
    generatedAt: "2026-12-01T10:02:01.000Z",
    ...overrides,
  };
}

test("escapeHtml escapes HTML special characters and backticks", () => {
  assert.strictEqual(
    escapeHtml(`<script>alert("xss")</script> & 'single' \`tick\``),
    "&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt; &amp; &#39;single&#39; &#96;tick&#96;",
  );
  assert.strictEqual(escapeHtml(null), "");
  assert.strictEqual(escapeHtml(undefined), "");
  assert.strictEqual(escapeHtml(42), "42");
});

test("renderPolyglotSweepReportHtml produces valid self-contained HTML5 dashboard with KPIs, SVGs, shard rows, and JSON export", () => {
  const state = createSampleState();
  const summary = createSampleSummary();
  const html = renderPolyglotSweepReportHtml(state, summary);

  assert.ok(html.startsWith("<!DOCTYPE html>"), "must start with HTML5 doctype");
  assert.ok(html.includes('<html lang="en">') && html.includes("</html>"), "must include html root");

  // KPI cards and header metadata
  assert.ok(html.includes("ERCOT N-1 Contingency Sweep"));
  assert.ok(html.includes("psweep_2026_n1_001"));
  assert.ok(html.includes("psse-n1"));
  assert.ok(html.includes("Power Systems (Transmission N-1 Contingency)"));
  assert.ok(html.includes("partial_success"));
  assert.ok(html.includes("1,000"));
  assert.ok(html.includes("3 / 4"));
  assert.ok(html.includes("75.0%"));
  assert.ok(html.includes("lhs"));
  assert.ok(html.includes("high-memory"));

  // Inline SVG whisker charts & metric stats
  const svgMatches = html.match(/<svg\b/g) ?? [];
  assert.strictEqual(svgMatches.length, 3, "must render one inline SVG chart per aggregated metric");
  assert.ok(html.includes("minBusVoltagePu"));
  assert.ok(html.includes("maxBranchLoadingPct"));
  assert.ok(html.includes("12 violations"));
  assert.ok(html.includes("0 violations"));
  assert.ok(html.includes("0.892"));
  assert.ok(html.includes("1.045"));
  assert.ok(html.includes("0.974"));
  assert.ok(html.includes("1.031"));

  // Shard table rows
  assert.ok(html.includes("#0"));
  assert.ok(html.includes("0–249"));
  assert.ok(html.includes("420 ms"));
  assert.ok(html.includes("1.35 s"));
  assert.ok(html.includes("Solver diverged at bus 412"));

  // Offline JSON export link
  const exportMatch = html.match(/<a\b[^>]*download="([^"]+)"[^>]*href="data:application\/json;charset=utf-8,([^"]+)"/);
  assert.ok(exportMatch, "must include offline data:application/json export link with download attribute");
  assert.strictEqual(exportMatch[1], "psweep_2026_n1_001-report.json");
  const decodedPayload = JSON.parse(decodeURIComponent(exportMatch[2]!)) as {
    sweep: PolyglotSweepState;
    summary: ReducedSweepSummary;
  };
  assert.strictEqual(decodedPayload.sweep.sweepId, state.sweepId);
  assert.strictEqual(decodedPayload.summary.passRate, 0.75);
});

test("renderPolyglotSweepReportHtml contains zero external http(s) URLs", () => {
  const html = renderPolyglotSweepReportHtml(createSampleState(), createSampleSummary());

  assert.ok(!/<script\b[^>]*\bsrc\s*=/i.test(html), "must not contain external <script src>");
  assert.ok(!/<link\b[^>]*\bhref\s*=/i.test(html), "must not contain external <link href>");
  assert.ok(!/\b(?:src|href)\s*=\s*["']https?:\/\//i.test(html), "must not contain http(s) src/href attributes");
  assert.ok(!/https?:\/\//i.test(html), "must not contain any http:// or https:// URLs anywhere");
});

test("renderPolyglotSweepReportHtml strictly escapes XSS payloads across title, sweepId, metricName, and shard error", () => {
  const xssScript = "<script>alert(1)</script>";
  const xssAttr = `"><img onerror=alert(1)>`;
  const xssBacktick = "`${alert(1)}`";

  const state = createSampleState({
    title: `Sweep ${xssScript} ${xssAttr}`,
    sweepId: `id_${xssAttr}_${xssBacktick}`,
    shards: [
      {
        shardIndex: 0,
        startSample: 0,
        endSample: 99,
        count: 100,
        manifestPath: "shards/shard-0.json",
        status: "failed",
        completedSamples: 0,
        failedSamples: 100,
        durationMs: 15,
        error: `Failure: ${xssScript} ${xssAttr} ${xssBacktick}`,
      },
    ],
  });

  const summary = createSampleSummary({
    sweepId: state.sweepId,
    aggregatedMetrics: {
      [`metric_${xssScript}_${xssAttr}`]: {
        min: 1,
        max: 10,
        mean: 5,
        p95: 9,
        violationCount: 1,
      },
    },
  });

  const html = renderPolyglotSweepReportHtml(state, summary);

  assert.ok(!html.includes(xssScript), "raw <script> payload must never appear unescaped");
  assert.ok(!html.includes("<img onerror=alert(1)>"), "raw <img onerror=...> payload must never appear unescaped");
  assert.ok(!html.includes("`"), "raw backtick must never appear unescaped in HTML");
  assert.ok(!html.includes("</script>"), "</script> must never appear anywhere in HTML or JSON export");

  assert.ok(html.includes("&lt;script&gt;alert(1)&lt;/script&gt;"));
  assert.ok(html.includes("&quot;&gt;&lt;img onerror=alert(1)&gt;"));
  assert.ok(html.includes("&#96;${alert(1)}&#96;"));

  // Verify JSON export link remains valid JSON despite XSS strings
  const exportMatch = html.match(/href="data:application\/json;charset=utf-8,([^"]+)"/);
  assert.ok(exportMatch, "export link must exist");
  const parsed = JSON.parse(decodeURIComponent(exportMatch[1]!)) as {
    sweep: PolyglotSweepState;
    summary: ReducedSweepSummary;
  };
  assert.strictEqual(parsed.sweep.title, state.title);
  assert.strictEqual(parsed.sweep.shards[0]?.error, state.shards[0]?.error);
});

test("renderPolyglotSweepReportHtml renders gracefully when summary is omitted", () => {
  const queuedState = createSampleState({
    status: "queued",
    completedAt: undefined,
    shards: [
      {
        shardIndex: 0,
        startSample: 0,
        endSample: 499,
        count: 500,
        manifestPath: "shards/shard-0.json",
        status: "queued",
      },
      {
        shardIndex: 1,
        startSample: 500,
        endSample: 999,
        count: 500,
        manifestPath: "shards/shard-1.json",
        status: "pending",
      },
    ],
    shardPlan: {
      totalShards: 2,
      shardSize: 500,
      arrayRange: "0-1",
      arrayThrottle: 2,
    },
  });

  const html = renderPolyglotSweepReportHtml(queuedState);

  assert.ok(html.startsWith("<!DOCTYPE html>"));
  assert.ok(html.includes("queued"));
  assert.ok(html.includes("0 / 2"));
  assert.ok(html.includes("Pending"));
  assert.ok(html.includes("Aggregated metrics are not available yet."));
  assert.strictEqual((html.match(/<svg\b/g) ?? []).length, 0, "should not render SVG charts without metrics");

  const exportMatch = html.match(/href="data:application\/json;charset=utf-8,([^"]+)"/);
  assert.ok(exportMatch);
  const parsed = JSON.parse(decodeURIComponent(exportMatch[1]!)) as { summary: ReducedSweepSummary | null };
  assert.strictEqual(parsed.summary, null);
});
