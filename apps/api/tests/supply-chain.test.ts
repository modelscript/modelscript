// SPDX-License-Identifier: AGPL-3.0-or-later

import express from "express";
import jwt from "jsonwebtoken";
import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { LibraryDatabase } from "../src/database.js";
import { JWT_SECRET, setAuthDatabase } from "../src/middleware/auth-middleware.js";
import { supplyChainRouter } from "../src/routes/supply-chain.js";
import { DigiKeyConnector } from "../src/services/supply-chain/digikey-connector.js";
import { MouserConnector } from "../src/services/supply-chain/mouser-connector.js";
import { NexarConnector } from "../src/services/supply-chain/nexar-connector.js";
import { SupplyChainOrchestrator } from "../src/services/supply-chain/orchestrator.js";
import type { BOMComponentInput } from "../src/services/supply-chain/types.js";

describe("Hybrid Multi-Tier Supply Chain & Sourcing Service", () => {
  it("queries mock quotes across Nexar, Digi-Key, and Mouser connectors", async () => {
    const nexar = new NexarConnector({ mockMode: true });
    const digikey = new DigiKeyConnector({ mockMode: true });
    const mouser = new MouserConnector({ mockMode: true });

    const [nexarQuotes, dkQuotes, mouserQuotes] = await Promise.all([
      nexar.searchPart("STM32H743IIT6"),
      digikey.searchPart("STM32H743IIT6"),
      mouser.searchPart("STM32H743IIT6"),
    ]);

    assert(nexarQuotes.length > 0);
    assert.strictEqual(nexarQuotes[0]!.mpn, "STM32H743IIT6");
    assert(nexarQuotes[0]!.stockAvailable > 0);

    assert(dkQuotes.length > 0);
    assert.strictEqual(dkQuotes[0]!.distributor, "DigiKey");
    assert.strictEqual(dkQuotes[0]!.packaging, "Cut Tape");

    assert(mouserQuotes.length > 0);
    assert.strictEqual(mouserQuotes[0]!.distributor, "Mouser");
    assert(mouserQuotes[0]!.priceBreaks.length > 0);
  });

  it("orchestrates multi-tier sourcing, caches results, and optimizes price breaks for build volumes", async () => {
    const orchestrator = new SupplyChainOrchestrator({
      cacheTtlMs: 5000,
      nexarConnector: new NexarConnector({ mockMode: true }),
      digiKeyConnector: new DigiKeyConnector({ mockMode: true }),
      mouserConnector: new MouserConnector({ mockMode: true }),
    });

    // 1. Initial query populates cache
    const quotes1 = await orchestrator.getQuotesForPart("GRM188R71C105KA12D");
    assert(quotes1.length >= 3, "Should aggregate quotes across all 3 distributors");

    // 2. Second query should hit cache immediately
    const quotes2 = await orchestrator.getQuotesForPart("GRM188R71C105KA12D");
    assert.strictEqual(quotes1, quotes2, "Should return cached reference");

    // 3. BOM scrubbing for 5,000 units
    const bom: BOMComponentInput[] = [
      {
        refDes: "U1",
        mpn: "STM32H743IIT6",
        footprint: "LQFP-176",
        approvedAlternates: ["STM32H753IIT6"],
      },
      {
        refDes: "C1,C2,C3,C4",
        mpn: "GRM188R71C105KA12D",
        footprint: "0603",
      },
      {
        refDes: "R1",
        mpn: "RC0603FR-0710KL",
        footprint: "0603",
      },
    ];

    const result = await orchestrator.scrubBOM(bom, 5000);

    assert.strictEqual(result.targetBuildQuantity, 5000);
    assert.strictEqual(result.uniqueParts, 3);
    assert(result.totalExtendedPrice > 0);
    assert(result.overallHealthScore >= 70, "Healthy BOM should have high score");

    // Check alternate qualification for U1
    const u1Plan = result.componentPlans.find((p) => p.requestedMpn === "STM32H743IIT6")!;
    assert(u1Plan.qualifiedAlternates.length > 0);
    assert.strictEqual(u1Plan.qualifiedAlternates[0]!.mpn, "STM32H753IIT6");
    assert.strictEqual(u1Plan.qualifiedAlternates[0]!.qualificationStatus, "DROP_IN_QUALIFIED");

    // Check single-sourced detection on C1..C4
    const capPlan = result.componentPlans.find((p) => p.requestedMpn === "GRM188R71C105KA12D")!;
    assert(capPlan.riskFlags.includes("SINGLE_SOURCED"));
  });

  it("detects Out-of-Stock and EOL risks correctly", async () => {
    const orchestrator = new SupplyChainOrchestrator({
      nexarConnector: new NexarConnector({ mockMode: true }),
      digiKeyConnector: new DigiKeyConnector({ mockMode: true }),
      mouserConnector: new MouserConnector({ mockMode: true }),
    });

    const riskyBOM: BOMComponentInput[] = [
      { refDes: "U1", mpn: "PART-OOS-CHIP" },
      { refDes: "U2", mpn: "PART-EOL-IC" },
    ];

    const result = await orchestrator.scrubBOM(riskyBOM, 100);

    assert(result.riskSummary.outOfStockCount >= 1, "Should flag out of stock part");
    assert(result.riskSummary.eolCount >= 1, "Should flag EOL part");
    assert(result.overallHealthScore < 70, "Unhealthy BOM should incur score penalties");
  });

  it("handles REST API requests for BOM scrubbing and part search", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "supply-chain-route-test-"));
    const db = new LibraryDatabase(tmpDir);
    setAuthDatabase(db);
    const user = db.createUser("scm_user", "scm@modelscript.test", "hash_pw", "SCM User");
    const authToken = jwt.sign(
      { id: user.id, username: user.username, email: user.email, accountType: user.account_type },
      JWT_SECRET,
      { expiresIn: "1h" },
    );

    const orchestrator = new SupplyChainOrchestrator({
      nexarConnector: new NexarConnector({ mockMode: true }),
      digiKeyConnector: new DigiKeyConnector({ mockMode: true }),
      mouserConnector: new MouserConnector({ mockMode: true }),
    });

    const app = express();
    app.locals["database"] = db;
    app.use(express.json());
    app.use("/api/v1/supply-chain", supplyChainRouter(orchestrator));

    const server = app.listen(0);
    const address = server.address() as any;
    const port = address.port;
    const baseUrl = `http://127.0.0.1:${port}/api/v1/supply-chain`;

    try {
      // Unauthenticated requests must be rejected with 401
      const unauthPart = await fetch(`${baseUrl}/part/STM32H743IIT6`);
      assert.strictEqual(unauthPart.status, 401);
      const unauthScrub = await fetch(`${baseUrl}/scrub-bom`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ components: [{ refDes: "U1", mpn: "STM32H743IIT6" }] }),
      });
      assert.strictEqual(unauthScrub.status, 401);

      // 1. GET /part/:mpn
      const partRes = await fetch(`${baseUrl}/part/STM32H743IIT6`, {
        headers: { Authorization: `Bearer ${authToken}` },
      });
      assert.strictEqual(partRes.status, 200);
      const partData = (await partRes.json()) as any;
      assert.strictEqual(partData.mpn, "STM32H743IIT6");
      assert(partData.totalQuotes > 0);

      // 2. POST /scrub-bom
      const scrubRes = await fetch(`${baseUrl}/scrub-bom`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${authToken}` },
        body: JSON.stringify({
          components: [
            { refDes: "U1", mpn: "STM32H743IIT6" },
            { refDes: "C1", mpn: "100nF-CAP" },
          ],
          targetQuantity: 500,
        }),
      });

      assert.strictEqual(scrubRes.status, 200);
      const scrubData = (await scrubRes.json()) as any;
      assert.strictEqual(scrubData.targetBuildQuantity, 500);
      assert.strictEqual(scrubData.uniqueParts, 2);
      assert(typeof scrubData.overallHealthScore === "number");

      // 3. Reject > 100 components
      const oversizedComponents = Array.from({ length: 101 }, (_, i) => ({
        refDes: `R${i + 1}`,
        mpn: "RC0603FR-0710KL",
      }));
      const oversizedRes = await fetch(`${baseUrl}/scrub-bom`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${authToken}` },
        body: JSON.stringify({ components: oversizedComponents, targetQuantity: 10 }),
      });
      assert.strictEqual(oversizedRes.status, 400);
    } finally {
      server.close();
      try {
        db.db.close();
        fs.rmSync(tmpDir, { recursive: true, force: true });
      } catch {
        // ignore cleanup error
      }
    }
  });

  it("rejects live-mode HTTP/network failures and returns [] on 0 results instead of fabricating mock quotes", async () => {
    const origFetch = globalThis.fetch;
    const prevFallback = process.env["MSX_SUPPLY_CHAIN_ALLOW_MOCK_FALLBACK"];
    delete process.env["MSX_SUPPLY_CHAIN_ALLOW_MOCK_FALLBACK"];

    try {
      const mouserLive = new MouserConnector({ apiKey: "mouser-live-key" });
      const digiKeyLive = new DigiKeyConnector({ clientId: "dk-id", clientSecret: "dk-secret" });
      const nexarLive = new NexarConnector({ clientId: "nx-id", clientSecret: "nx-secret" });

      // 1. Keyless demo mode still returns mock quotes when mockMode is omitted
      const keylessMouser = new MouserConnector({ apiKey: undefined });
      const keylessQuotes = await keylessMouser.searchPart("STM32H743IIT6");
      assert(keylessQuotes.length > 0);
      assert.strictEqual(keylessQuotes[0]!.distributor, "Mouser");

      // 2. HTTP 500 on upstream search / OAuth must reject (not return mock quotes)
      globalThis.fetch = (async (input: string | URL | Request) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url.includes("/oauth2/token") || url.includes("/connect/token")) {
          return new Response(JSON.stringify({ access_token: "live-token", expires_in: 3600 }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        return new Response(JSON.stringify({ error: "Upstream unavailable" }), {
          status: 503,
          headers: { "Content-Type": "application/json" },
        });
      }) as typeof fetch;

      await assert.rejects(() => mouserLive.searchPart("STM32H743IIT6"), /HTTP 503/);
      await assert.rejects(() => digiKeyLive.searchPart("STM32H743IIT6"), /HTTP 503/);
      await assert.rejects(() => nexarLive.searchPart("STM32H743IIT6"), /HTTP 503/);

      // Orchestrator returns [] when all live connectors fail (no fabricated mock quotes)
      const liveOrchestrator = new SupplyChainOrchestrator({
        nexarConnector: nexarLive,
        digiKeyConnector: digiKeyLive,
        mouserConnector: mouserLive,
      });
      const failedQuotes = await liveOrchestrator.getQuotesForPart("STM32H743IIT6");
      assert.deepStrictEqual(failedQuotes, []);

      // 3. OAuth failure must also reject (not silently fall back to mock quotes)
      const digiKeyOauthFail = new DigiKeyConnector({ clientId: "dk-id", clientSecret: "dk-secret" });
      const nexarOauthFail = new NexarConnector({ clientId: "nx-id", clientSecret: "nx-secret" });
      globalThis.fetch = (async () => new Response("unauthorized", { status: 401 })) as typeof fetch;
      await assert.rejects(
        () => digiKeyOauthFail.searchPart("STM32H743IIT6"),
        /OAuth token request failed with HTTP 401/,
      );
      await assert.rejects(
        () => nexarOauthFail.searchPart("STM32H743IIT6"),
        /OAuth token request failed with HTTP 401/,
      );

      // 4. Network errors must reject
      globalThis.fetch = (async () => {
        throw new Error("ECONNREFUSED");
      }) as typeof fetch;
      await assert.rejects(() => mouserLive.searchPart("STM32H743IIT6"), /ECONNREFUSED/);
      await assert.rejects(() => digiKeyLive.searchPart("STM32H743IIT6"), /ECONNREFUSED/);
      await assert.rejects(() => nexarLive.searchPart("STM32H743IIT6"), /ECONNREFUSED/);

      // 5. HTTP 200 with 0 results must return [] (not mock quotes)
      globalThis.fetch = (async (input: string | URL | Request) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url.includes("/oauth2/token") || url.includes("/connect/token")) {
          return new Response(JSON.stringify({ access_token: "live-token", expires_in: 3600 }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (url.includes("mouser.com")) {
          return new Response(JSON.stringify({ SearchResults: { Parts: [] } }), { status: 200 });
        }
        if (url.includes("digikey.com")) {
          return new Response(JSON.stringify({ Products: [] }), { status: 200 });
        }
        return new Response(JSON.stringify({ data: { supSearchMpn: { results: [] } } }), { status: 200 });
      }) as typeof fetch;

      assert.deepStrictEqual(await mouserLive.searchPart("UNKNOWN-MPN"), []);
      assert.deepStrictEqual(await digiKeyLive.searchPart("UNKNOWN-MPN"), []);
      assert.deepStrictEqual(await nexarLive.searchPart("UNKNOWN-MPN"), []);

      // 6. Explicit MSX_SUPPLY_CHAIN_ALLOW_MOCK_FALLBACK=1 restores fallback on failure
      process.env["MSX_SUPPLY_CHAIN_ALLOW_MOCK_FALLBACK"] = "1";
      globalThis.fetch = (async () => new Response("bad gateway", { status: 502 })) as typeof fetch;
      const fallbackMouser = await mouserLive.searchPart("STM32H743IIT6");
      const fallbackDigiKey = await digiKeyLive.searchPart("STM32H743IIT6");
      const fallbackNexar = await nexarLive.searchPart("STM32H743IIT6");
      assert.strictEqual(fallbackMouser[0]!.distributor, "Mouser");
      assert.strictEqual(fallbackDigiKey[0]!.distributor, "DigiKey");
      assert.strictEqual(fallbackNexar[0]!.distributor, "OctopartAggregated");
    } finally {
      globalThis.fetch = origFetch;
      if (prevFallback === undefined) delete process.env["MSX_SUPPLY_CHAIN_ALLOW_MOCK_FALLBACK"];
      else process.env["MSX_SUPPLY_CHAIN_ALLOW_MOCK_FALLBACK"] = prevFallback;
    }
  });
});
