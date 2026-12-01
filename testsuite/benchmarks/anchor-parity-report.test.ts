// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  ANCHOR_LANGUAGES,
  renderParityReportHtml,
  runAnchorParityBenchmarks,
  type AnchorParityReport,
} from "../../scripts/bench/generate-parity-report.js";

describe("Anchor-Language Parity Benchmark Runner & Report Generator", () => {
  it("evaluates all 8 anchor languages with betaPromotionMutated === false and all rmse <= tolerance", async () => {
    const report = await runAnchorParityBenchmarks();

    assert.strictEqual(report.betaPromotionMutated, false);
    assert.strictEqual(report.summary.totalLanguages, 8);
    assert.strictEqual(report.summary.passedCount, 8);
    assert.strictEqual(report.summary.failedCount, 0);
    assert.strictEqual(report.results.length, 8);
    assert.ok(Number.isFinite(report.summary.maxObservedRmse));

    const seenLanguages = new Set(report.results.map((r) => r.language));
    for (const lang of ANCHOR_LANGUAGES) {
      assert.ok(seenLanguages.has(lang), `Expected benchmark result for anchor language '${lang}'`);
    }

    for (const r of report.results) {
      assert.strictEqual(r.passed, true, `Benchmark '${r.language}/${r.benchmarkId}' failed: ${r.details}`);
      assert.ok(Number.isFinite(r.rmse) && r.rmse >= 0, `Expected finite non-negative RMSE for ${r.language}`);
      assert.ok(
        r.rmse <= r.tolerance,
        `RMSE (${r.rmse}) exceeded tolerance (${r.tolerance}) for ${r.language}: ${r.details}`,
      );
      assert.ok(
        Number.isFinite(r.maxRelativeError) && r.maxRelativeError >= 0,
        `Expected finite maxRelativeError for ${r.language}`,
      );
      assert.ok(r.durationMs >= 0, `Expected non-negative durationMs for ${r.language}`);
      assert.ok(r.referenceStandard.length > 0, `Expected non-empty referenceStandard for ${r.language}`);
      assert.ok(r.details.length > 0, `Expected non-empty details for ${r.language}`);
    }
  });

  it("supports filtering by specific anchor language subset", async () => {
    const subset = await runAnchorParityBenchmarks({ languages: ["modelica", "spice"] });
    assert.strictEqual(subset.betaPromotionMutated, false);
    assert.strictEqual(subset.summary.totalLanguages, 2);
    assert.strictEqual(subset.summary.passedCount, 2);
    assert.strictEqual(subset.summary.failedCount, 0);
    assert.deepStrictEqual(
      subset.results.map((r) => r.language),
      ["modelica", "spice"],
    );
  });

  it("renders valid self-contained dark-mode HTML5 with zero external URLs and strict escaping", async () => {
    const report = await runAnchorParityBenchmarks();
    const html = renderParityReportHtml(report);

    assert.ok(html.startsWith("<!DOCTYPE html>"), "HTML must start with HTML5 doctype");
    assert.ok(html.includes('<html lang="en">') && html.includes("</html>"));
    assert.ok(!/https?:\/\//i.test(html), "Rendered HTML must contain zero http:// or https:// external URLs");

    for (const lang of ANCHOR_LANGUAGES) {
      assert.ok(html.includes(lang), `Rendered HTML must include anchor language '${lang}'`);
    }

    // Verify strict escaping of &, <, >, ", ', `
    const xssPayload = `<script>alert("xss"&'1'\`2\`)</script>`;
    const syntheticReport: AnchorParityReport = {
      generatedAt: "2026-01-01T00:00:00Z",
      betaPromotionMutated: false,
      summary: {
        totalLanguages: 1,
        passedCount: 1,
        failedCount: 0,
        maxObservedRmse: 0,
      },
      results: [
        {
          language: "modelica",
          benchmarkId: `id_${xssPayload}`,
          referenceStandard: `std_${xssPayload}`,
          passed: true,
          rmse: 0,
          maxRelativeError: 0,
          tolerance: 1e-4,
          durationMs: 1.0,
          details: `det_${xssPayload}`,
        },
      ],
    };

    const escapedHtml = renderParityReportHtml(syntheticReport);
    assert.ok(!escapedHtml.includes("<script>"), "Unescaped <script> tag must not appear in HTML");
    assert.ok(
      escapedHtml.includes("&lt;script&gt;alert(&quot;xss&quot;&amp;&#39;1&#39;&#96;2&#96;)&lt;/script&gt;"),
      "All 6 special HTML characters (&, <, >, \", ', `) must be strictly escaped",
    );
  });
});
