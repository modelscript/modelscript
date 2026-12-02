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

test("Prometheus /metrics endpoint", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "metrics-test-"));
  const db = new LibraryDatabase(tmpDir);
  const app = createApp({ database: db, enableWorkers: false });
  const prevMetricsToken = process.env["METRICS_TOKEN"];

  t.after(() => {
    if (prevMetricsToken === undefined) {
      delete process.env["METRICS_TOKEN"];
    } else {
      process.env["METRICS_TOKEN"] = prevMetricsToken;
    }
    try {
      db.db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // ignore cleanup errors
    }
  });

  await t.test(
    "returns 200 text/plain Prometheus exposition format from loopback when METRICS_TOKEN is unset",
    async () => {
      delete process.env["METRICS_TOKEN"];
      const res = await request(app).get("/metrics");
      assert.strictEqual(res.status, 200);
      assert.match(res.headers["content-type"] ?? "", /text\/plain/);
      for (const metricName of [
        "modelscript_http_requests_total",
        "modelscript_http_errors_4xx_total",
        "modelscript_http_errors_5xx_total",
        "modelscript_http_request_duration_ms_sum",
        "modelscript_http_request_duration_ms_count",
        "modelscript_process_uptime_seconds",
        "modelscript_process_resident_memory_bytes",
        "modelscript_process_heap_used_bytes",
        "modelscript_database_up 1",
      ]) {
        assert.ok(res.text.includes(metricName), `Expected metric output to include '${metricName}'`);
      }
    },
  );

  await t.test("enforces Bearer METRICS_TOKEN when configured", async () => {
    process.env["METRICS_TOKEN"] = "super-secret-scrape-token";

    const missingAuth = await request(app).get("/metrics");
    assert.strictEqual(missingAuth.status, 401);

    const wrongAuth = await request(app).get("/metrics").set("Authorization", "Bearer wrong-token");
    assert.strictEqual(wrongAuth.status, 401);

    const validAuth = await request(app).get("/metrics").set("Authorization", "Bearer super-secret-scrape-token");
    assert.strictEqual(validAuth.status, 200);
    assert.ok(validAuth.text.includes("modelscript_http_requests_total"));
  });
});
