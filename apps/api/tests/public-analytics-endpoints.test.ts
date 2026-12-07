// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import request from "supertest";

process.env["NODE_ENV"] = "test";

import { createApp } from "../src/app.js";
import { LibraryDatabase } from "../src/database.js";
import { FeatureFlagService } from "../src/services/feature-flag-service.js";
import { locationService } from "../src/services/location.js";
import { LibraryStorage } from "../src/storage.js";
import { makePublicPlaceholderEmail } from "../src/util/public-db-mode.js";

test("Open-Commons Public Analytics, Exports, K-Anonymity & Sanitized Metrics", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "public-analytics-test-"));
  const prevEdition = process.env["MSX_EDITION"];
  const prevAnalyticsFlag = process.env["FEATURE_FLAG_ANALYTICS_API"];
  const prevStrict = process.env["FEATURE_FLAG_TEST_STRICT"];

  t.after(() => {
    if (prevEdition === undefined) delete process.env["MSX_EDITION"];
    else process.env["MSX_EDITION"] = prevEdition;
    if (prevAnalyticsFlag === undefined) delete process.env["FEATURE_FLAG_ANALYTICS_API"];
    else process.env["FEATURE_FLAG_ANALYTICS_API"] = prevAnalyticsFlag;
    if (prevStrict === undefined) delete process.env["FEATURE_FLAG_TEST_STRICT"];
    else process.env["FEATURE_FLAG_TEST_STRICT"] = prevStrict;
    locationService.resetSeenHits();
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  });

  await t.test("LocationService classifies human/bot/automated and normalizes referrer hosts", () => {
    assert.equal(locationService.classifyTrafficUserAgent("Mozilla/5.0 (X11; Linux x86_64) Chrome/125.0"), "human");
    assert.equal(locationService.classifyTrafficUserAgent("Googlebot/2.1 (+http://www.google.com/bot.html)"), "bot");
    assert.equal(locationService.classifyTrafficUserAgent("GPTBot/1.0"), "bot");
    assert.equal(locationService.classifyTrafficUserAgent("curl/8.5.0"), "automated");
    assert.equal(locationService.classifyTrafficUserAgent("go-http-client/2.0"), "automated");

    assert.equal(
      locationService.normalizeReferrerHost("https://www.GitHub.com/modelscript/modelscript?tab=readme#top"),
      "github.com",
    );
    assert.equal(locationService.normalizeReferrerHost("https://modelscript.org/guide/intro"), null);
    assert.equal(locationService.normalizeReferrerHost("https://modelscript.net/explore"), null);
    assert.equal(locationService.normalizeReferrerHost("http://localhost:3000/test"), null);
    assert.equal(locationService.normalizeReferrerHost("http://192.168.1.10/login"), null);
    assert.equal(locationService.normalizeReferrerHost("javascript:alert(1)"), null);
    assert.equal(locationService.normalizeReferrerHost("https://custom.example.org/foo", ["custom.example.org"]), null);
  });

  await t.test("Public analytics, export, and metrics endpoints return 404 when MSX_EDITION != fe", async () => {
    process.env["MSX_EDITION"] = "ce";
    const ceDir = path.join(tmpDir, "ce-db");
    const db = new LibraryDatabase(ceDir);
    const storage = new LibraryStorage(path.join(tmpDir, "ce-storage"));
    const app = createApp({ database: db, storage, enableWorkers: false });
    const flags = app.locals["featureFlagService"] as FeatureFlagService;
    flags.setFlag("public_open_data", true, "admin,beta_tester,user,guest");

    try {
      await request(app).get("/api/v1/public-db/analytics").expect(404);
      await request(app).get("/api/v1/public-db/analytics/export?table=page_views_daily").expect(404);
      await request(app).get("/api/v1/public-db/metrics").expect(404);
    } finally {
      app.locals["jobQueue"]?.clear();
      db.close();
    }
  });

  await t.test("POST /api/v1/analytics/client-error is gated by analytics_api flag", async () => {
    process.env["MSX_EDITION"] = "fe";
    process.env["FEATURE_FLAG_TEST_STRICT"] = "true";
    delete process.env["FEATURE_FLAG_ANALYTICS_API"];
    const gatedDir = path.join(tmpDir, "gated-db");
    const db = new LibraryDatabase(gatedDir);
    const storage = new LibraryStorage(path.join(tmpDir, "gated-storage"));
    const app = createApp({ database: db, storage, enableWorkers: false });
    const flags = app.locals["featureFlagService"] as FeatureFlagService;
    flags.setFlag("analytics_api", false);

    try {
      await request(app)
        .post("/api/v1/analytics/client-error")
        .send({ name: "TypeError", message: "boom", path: "/editor" })
        .expect(404);

      flags.setFlag("analytics_api", true);
      await request(app)
        .post("/api/v1/analytics/client-error")
        .send({ name: "TypeError", message: "boom", path: "/editor?tab=sim" })
        .expect(202);

      const summary = db.getPageAnalyticsSummary(7);
      assert.ok(
        summary.clientErrors.some((e) => e.errorName === "TypeError" && e.path === "/editor" && e.occurrences === 1),
      );
    } finally {
      app.locals["jobQueue"]?.clear();
      db.close();
    }
  });

  await t.test(
    "FE public-db analytics, CSV/JSON exports, post k-anonymity, and sanitized /metrics work unauthenticated",
    async () => {
      process.env["MSX_EDITION"] = "fe";
      process.env["FEATURE_FLAG_TEST_STRICT"] = "true";
      const feDir = path.join(tmpDir, "fe-db");
      const db = new LibraryDatabase(feDir);
      const storage = new LibraryStorage(path.join(tmpDir, "fe-storage"));
      const app = createApp({ database: db, storage, enableWorkers: false });
      const flags = app.locals["featureFlagService"] as FeatureFlagService;
      flags.setFlag("public_open_data", true, "admin,beta_tester,user,guest");
      flags.setFlag("community_social", true, "admin,beta_tester,user,guest");
      flags.setFlag("analytics_api", true);

      try {
        locationService.resetSeenHits();
        const user = db.registerFederatedUser("alice", makePublicPlaceholderEmail("github", "101"), "github", "101");
        const post = db.createPost(user.id, "Open Modelica simulation results");

        // Record 6 views from DE/BY (above region threshold 5) and 2 from JP/13 (below region threshold 5 and country threshold 3)
        const today = new Date().toISOString().slice(0, 10);
        for (let i = 0; i < 6; i++) {
          await request(app)
            .post("/api/v1/analytics/pageview")
            .set("User-Agent", `Mozilla/5.0 (TestClient/${i}) Chrome/125.0`)
            .set("CF-IPCountry", "DE")
            .set("CF-Region-Code", "BY")
            .send({ path: "/packages/Modelica", surface: "web", referrer: "https://news.ycombinator.com/item?id=123" })
            .expect(202);
          db.incrementPostView(post.id, "DE", "BY");
        }
        for (let i = 0; i < 2; i++) {
          await request(app)
            .post("/api/v1/analytics/pageview")
            .set("User-Agent", `Mozilla/5.0 (TestClientJP/${i}) Chrome/125.0`)
            .set("CF-IPCountry", "JP")
            .set("CF-Region-Code", "13")
            .send({ path: "/guide/intro", surface: "docs" })
            .expect(202);
          db.incrementPostView(post.id, "JP", "13");
        }

        // 1 bot + 1 automated hit
        const botRes = await request(app)
          .post("/api/v1/analytics/pageview")
          .set("User-Agent", "GPTBot/1.0")
          .send({ path: "/packages/Modelica", surface: "web" })
          .expect(202);
        assert.equal(botRes.body.counted, false);
        assert.equal(botRes.body.ignored, "bot");

        const cliRes = await request(app)
          .post("/api/v1/analytics/pageview")
          .set("User-Agent", "curl/8.5.0")
          .send({ path: "/packages/Modelica", surface: "web" })
          .expect(202);
        assert.equal(cliRes.body.counted, false);
        assert.equal(cliRes.body.ignored, "automated");

        db.recordCommonsActivity("wasm_sim_runs", "modelica", 9, today);

        // 1. Public analytics summary endpoint (unauthenticated)
        const pubAnalytics = await request(app).get("/api/v1/public-db/analytics?days=30&surface=all").expect(200);
        assert.equal(pubAnalytics.body.totals.totalViews, 8);
        assert.equal(pubAnalytics.body.totals.siteUniqueViews, 8);
        assert.equal(pubAnalytics.body.trafficByClass.human, 8);
        assert.equal(pubAnalytics.body.trafficByClass.bot, 1);
        assert.equal(pubAnalytics.body.trafficByClass.automated, 1);
        assert.equal(pubAnalytics.body.methodology.cookieless, true);
        assert.equal(pubAnalytics.body.methodology.license, "CC0-1.0");
        assert.equal(pubAnalytics.body.methodology.geoRegionMinCount, 5);
        assert.equal(pubAnalytics.body.methodology.geoCountryMinCount, 3);
        assert.ok(
          pubAnalytics.body.topReferrers.some(
            (r: { referrerHost: string; views: number }) => r.referrerHost === "news.ycombinator.com" && r.views === 6,
          ),
        );
        // Small-cell k-anonymity: DE/BY (6) kept; JP (2 < 3) rolled into OTHER; JP/13 omitted from regionBreakdown
        assert.ok(
          pubAnalytics.body.countryBreakdown.some(
            (c: { countryCode: string; views: number }) => c.countryCode === "DE" && c.views === 6,
          ),
        );
        assert.ok(
          pubAnalytics.body.countryBreakdown.some(
            (c: { countryCode: string; views: number }) => c.countryCode === "OTHER" && c.views === 2,
          ),
        );
        assert.equal(
          pubAnalytics.body.regionBreakdown.some((r: { countryCode: string }) => r.countryCode === "JP"),
          false,
        );

        // 2. Post analytics k-anonymity in FE mode
        const postAnalytics = await request(app).get(`/api/v1/social/posts/${post.id}/analytics`).expect(200);
        assert.ok(
          postAnalytics.body.location_stats.some(
            (c: { country: string; views: number }) => c.country === "DE" && c.views === 6,
          ),
        );
        assert.ok(
          postAnalytics.body.location_stats.some(
            (c: { country: string; views: number }) => c.country === "OTHER" && c.views === 2,
          ),
        );
        assert.equal(
          postAnalytics.body.region_stats.some((r: { country: string }) => r.country === "JP"),
          false,
        );

        // 3. Standalone JSON & CSV exports
        const jsonExport = await request(app)
          .get("/api/v1/public-db/analytics/export?table=page_location_stats_daily&format=json&days=30")
          .expect(200);
        assert.equal(jsonExport.body.license, "CC0-1.0");
        assert.equal(jsonExport.body.kAnonymized, true);
        assert.ok(
          jsonExport.body.rows.some(
            (r: { country_code: string; views_count: number }) => r.country_code === "OTHER" && r.views_count === 2,
          ),
        );

        const csvExport = await request(app)
          .get("/api/v1/public-db/analytics/export?table=page_views_daily&format=csv&days=30")
          .expect(200);
        assert.match(csvExport.headers["content-type"] ?? "", /text\/csv/);
        assert.ok(csvExport.text.includes("view_date,surface,path,views_count,unique_visitors"));
        assert.ok(csvExport.text.includes("/packages/Modelica"));

        await request(app).get("/api/v1/public-db/analytics/export?table=users").expect(400);

        // 4. Sanitized public Prometheus metrics
        const pubMetrics = await request(app).get("/api/v1/public-db/metrics").expect(200);
        assert.match(pubMetrics.headers["content-type"] ?? "", /text\/plain/);
        assert.ok(pubMetrics.text.includes("modelscript_http_requests_total"));
        assert.ok(pubMetrics.text.includes("modelscript_packages_total"));
        assert.equal(pubMetrics.text.includes("modelscript_moderation_pending_reports"), false);
        assert.equal(pubMetrics.text.includes("modelscript_quarantined_resources_total"), false);
        assert.equal(pubMetrics.text.includes("modelscript_audit_chain_valid"), false);
      } finally {
        app.locals["jobQueue"]?.clear();
        db.close();
      }
    },
  );
});
