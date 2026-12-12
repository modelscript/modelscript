// SPDX-License-Identifier: AGPL-3.0-or-later

import Database from "better-sqlite3";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { describe } from "node:test";
import yazl from "yazl";
import { allMigrations, SqliteMigrationRunner } from "../src/migrations/index.js";
import {
  acquireOfacLock,
  getActiveOfacSnapshot,
  ingestOfacArchives,
  OfacScreeningService,
  resolveOfacConfig,
  streamParseOfacZipBuffer,
} from "../src/services/ofac/index.js";

function makeZipBuffer(entryName: string, content: string): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const zipfile = new yazl.ZipFile();
    const chunks: Buffer[] = [];
    zipfile.outputStream.on("data", (chunk: Buffer) => chunks.push(chunk));
    zipfile.outputStream.on("end", () => resolve(Buffer.concat(chunks)));
    zipfile.outputStream.on("error", reject);
    zipfile.addBuffer(Buffer.from(content, "utf8"), entryName);
    zipfile.end();
  });
}

async function setupMigratedDb(): Promise<Database.Database> {
  const db = new Database(":memory:");
  new SqliteMigrationRunner(db, ":memory:").runPendingSync(allMigrations);
  return db;
}

const fixturesDir = path.resolve(import.meta.dirname, "fixtures/ofac");
const sdnXml = fs.readFileSync(path.join(fixturesDir, "sdn_enhanced_sample.xml"), "utf8");
const consXml = fs.readFileSync(path.join(fixturesDir, "cons_enhanced_sample.xml"), "utf8");

describe("Offline OFAC Sanctions Screening (SDN_ENHANCED + CONS_ENHANCED)", () => {
  test("stream-parses SDN_ENHANCED and CONS_ENHANCED XML inside ZIPs and rejects corrupt XML", async () => {
    const sdnZip = await makeZipBuffer("SDN_ENHANCED.XML", sdnXml);
    const consZip = await makeZipBuffer("CONS_ENHANCED.XML", consXml);

    const sdnEntities: string[] = [];
    await streamParseOfacZipBuffer(sdnZip, "SDN", (e) => {
      sdnEntities.push(e.entityId);
    });
    assert.deepStrictEqual(sdnEntities, ["SDN-1001", "SDN-2002"]);

    const consEntities: string[] = [];
    await streamParseOfacZipBuffer(consZip, "CONS", (e) => {
      consEntities.push(e.entityId);
    });
    assert.deepStrictEqual(consEntities, ["CONS-3003"]);

    const corruptZip = await makeZipBuffer("SDN_ENHANCED.XML", "<sanctionsData><entities><entity id='1'>unclosed");
    await assert.rejects(() => streamParseOfacZipBuffer(corruptZip, "SDN", () => {}), /Corrupt/i);
  });

  test("unchanged SHA-256 hash skips re-indexing", async () => {
    const db = await setupMigratedDb();
    try {
      const sdnZip = await makeZipBuffer("SDN_ENHANCED.XML", sdnXml);
      const consZip = await makeZipBuffer("CONS_ENHANCED.XML", consXml);

      const first = await ingestOfacArchives(db, { sdnZip, consZip });
      assert.strictEqual(first.skipped, false);
      assert.strictEqual(first.entityCount, 3);

      const second = await ingestOfacArchives(db, { sdnZip, consZip });
      assert.strictEqual(second.skipped, true);
      assert.strictEqual(second.reason, "unchanged_hash");
      assert.strictEqual(second.snapshotId, first.snapshotId);
    } finally {
      db.close();
    }
  });

  test("atomic snapshot swap rolls back on mid-import failure and preserves live snapshot", async () => {
    const db = await setupMigratedDb();
    try {
      const sdnZip1 = await makeZipBuffer("SDN_ENHANCED.XML", sdnXml);
      const consZip1 = await makeZipBuffer("CONS_ENHANCED.XML", consXml);
      const snap1 = await ingestOfacArchives(db, { sdnZip: sdnZip1, consZip: consZip1 });

      const modifiedCons = consXml.replace("CONS-3003", "CONS-9999");
      const consZip2 = await makeZipBuffer("CONS_ENHANCED.XML", modifiedCons);

      await assert.rejects(
        () =>
          ingestOfacArchives(db, {
            sdnZip: sdnZip1,
            consZip: consZip2,
            onBeforeCommit: () => {
              throw new Error("Simulated mid-import failure");
            },
          }),
        /Simulated mid-import failure/,
      );

      const active = getActiveOfacSnapshot(db);
      assert.strictEqual(active?.snapshot_id, snap1.snapshotId);

      // Live checks still work against snap1 without reading partial data
      const screener = new OfacScreeningService(db);
      const res = screener.screen({ identifiers: [{ type: "vessel_imo", value: "IMO 9123456" }] });
      assert.strictEqual(res.decision, "match");
      assert.strictEqual(res.snapshotId, snap1.snapshotId);
      assert.deepStrictEqual(res.matchedEntityIds, ["CONS-3003"]);
    } finally {
      db.close();
    }
  });

  test("hard identifier matching (passport, crypto, BIC, vessel IMO) and audit persistence", async () => {
    const db = await setupMigratedDb();
    try {
      const sdnZip = await makeZipBuffer("SDN_ENHANCED.XML", sdnXml);
      const consZip = await makeZipBuffer("CONS_ENHANCED.XML", consXml);
      await ingestOfacArchives(db, { sdnZip, consZip });

      const screener = new OfacScreeningService(db);

      const cryptoHit = screener.screen({
        name: "Unrelated Name",
        identifiers: [{ type: "crypto_address", value: "1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa" }],
        checkpoint: "test_hard_id",
      });
      assert.strictEqual(cryptoHit.decision, "match");
      assert.ok(cryptoHit.matchedEntityIds.includes("SDN-1001"));
      assert.ok(cryptoHit.programs.includes("SDGT"));
      assert.ok(cryptoHit.auditId !== null);

      const bicHit = screener.screen({
        identifiers: [{ type: "bic", value: "vhor-rumm-xxx" }],
      });
      assert.strictEqual(bicHit.decision, "match");
      assert.ok(bicHit.matchedEntityIds.includes("SDN-2002"));

      const auditCount = (db.prepare("SELECT COUNT(*) AS c FROM ofac_screening_audit").get() as { c: number }).c;
      assert.strictEqual(auditCount, 2);
    } finally {
      db.close();
    }
  });

  test("alias matching, corporate suffix normalization, and DOB/country tie-breaking without auto-clear", async () => {
    const db = await setupMigratedDb();
    try {
      const sdnZip = await makeZipBuffer("SDN_ENHANCED.XML", sdnXml);
      const consZip = await makeZipBuffer("CONS_ENHANCED.XML", consXml);
      await ingestOfacArchives(db, { sdnZip, consZip });

      const screener = new OfacScreeningService(db);

      // Corporate suffix stripped: "Volga Horizon Trading Inc." matches "Volga Horizon Trading LLC"
      const corpHit = screener.screen({
        name: "Volga Horizon Trading Inc.",
        entityType: "entity",
      });
      assert.strictEqual(corpHit.decision, "match");
      assert.ok(corpHit.matchedEntityIds.includes("SDN-2002"));

      // Alias match with matching DOB & country boosts confidence
      const aliasWithDob = screener.screen({
        name: "Tariq Mansour",
        entityType: "individual",
        birthYear: 1978,
        nationality: "IR",
      });
      assert.strictEqual(aliasWithDob.decision, "match");
      assert.ok(aliasWithDob.matchedEntityIds.includes("SDN-1001"));

      // Ambiguous name hit with differing DOB must NOT auto-clear (stays >= review)
      const aliasDiffDob = screener.screen({
        name: "Tariq Mansour",
        entityType: "individual",
        birthYear: 1961,
      });
      assert.notStrictEqual(aliasDiffDob.decision, "clear");
      assert.ok(aliasDiffDob.matchedEntityIds.includes("SDN-1001"));

      // Clearly unrelated name returns clear
      const clean = screener.screen({
        name: "Jane Doe Robotics Engineering",
        entityType: "entity",
        country: "US",
      });
      assert.strictEqual(clean.decision, "clear");
    } finally {
      db.close();
    }
  });

  test("config-driven embargoed country & region flagging", async () => {
    const db = await setupMigratedDb();
    try {
      const cfg = resolveOfacConfig({
        OFAC_EMBARGOED_COUNTRIES: "CU,IR,KP,SY",
        OFAC_EMBARGOED_REGIONS: "UA-43,CRIMEA",
      } as unknown as NodeJS.ProcessEnv);
      const screener = new OfacScreeningService(db, cfg);

      const cuHit = screener.screen({ name: "Safe Name", billingCountry: "CU" });
      assert.strictEqual(cuHit.decision, "match");
      assert.strictEqual(cuHit.embargoHit, true);

      const regionHit = screener.screen({ name: "Safe Name", addresses: ["Simferopol, Crimea"] });
      assert.strictEqual(regionHit.decision, "match");
      assert.strictEqual(regionHit.embargoHit, true);

      const usClear = screener.screen({ name: "Safe Name", billingCountry: "US" });
      assert.strictEqual(usClear.decision, "clear");
      assert.strictEqual(usClear.embargoHit, false);
    } finally {
      db.close();
    }
  });

  test("lockfile prevents overlapping sync runs", () => {
    const tmpLock = path.join(os.tmpdir(), `ofac-test-lock-${Date.now()}.lock`);
    const release = acquireOfacLock(tmpLock);
    try {
      assert.throws(() => acquireOfacLock(tmpLock), /already held/);
    } finally {
      release();
    }
    // After release, lock can be acquired again
    const release2 = acquireOfacLock(tmpLock);
    release2();
  });
});
