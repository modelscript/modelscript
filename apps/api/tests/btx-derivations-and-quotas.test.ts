// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { LibraryDatabase } from "../src/database.js";
import { enqueueBtxDerivation, getBtxQuotaStatus } from "../src/routes/btx.js";

describe("BTX Derivation Matrix & Platform Quota Enforcement", () => {
  let tmpDir: string;
  let db: LibraryDatabase;
  let userId: number;

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "msx-btx-api-test-"));
    db = new LibraryDatabase(tmpDir);
    const created = db.createUser("btx_tester", "btx_tester@example.com", "hashed_pw");
    userId = created.id;
  });

  after(() => {
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("enqueues primary derivation idempotently, supports lazy multi-quant derivations, and enforces free-tier quota", () => {
    const seed06 = "sha256:seed06b_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const seed15 = "sha256:seed15b_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

    // 1. Primary auto-publish derivation
    const first = enqueueBtxDerivation(db, {
      packageName: "@modelscript/cfd-fvm",
      packageVersion: "1.0.0",
      btxKind: "btx-expert",
      baseSeedPackage: "@modelscript/seed-0.6b@^1.0.0",
      baseSeedCid: seed06,
      quantProfile: "bipolar-1bit",
      datasetShardCids: ["sha256:shard1"],
      triggerMode: "publish_auto",
      requestedByUserId: userId,
    });
    assert.equal(first.created, true);
    assert.equal(first.quotaBlocked, false);
    assert.equal(first.derivation.status, "queued");
    assert.equal(first.derivation.is_runnable, 0);
    assert.ok(first.derivation.training_run_uid?.startsWith("btx_"));

    // 2. Idempotent re-enqueue returns existing derivation without consuming extra quota
    const dup = enqueueBtxDerivation(db, {
      packageName: "@modelscript/cfd-fvm",
      packageVersion: "1.0.0",
      btxKind: "btx-expert",
      baseSeedPackage: "@modelscript/seed-0.6b@^1.0.0",
      baseSeedCid: seed06,
      quantProfile: "bipolar-1bit",
      datasetShardCids: ["sha256:shard1"],
      triggerMode: "publish_auto",
      requestedByUserId: userId,
    });
    assert.equal(dup.created, false);
    assert.equal(dup.derivation.derivation_key, first.derivation.derivation_key);
    assert.equal(dup.quota.publicExpertBuildsUsed, 1);

    // 3. Lazy on-demand derivation for secondary 1.5B seed + int4-g128 quant
    const lazy = enqueueBtxDerivation(db, {
      packageName: "@modelscript/cfd-fvm",
      packageVersion: "1.0.0",
      btxKind: "btx-expert",
      baseSeedPackage: "@modelscript/seed-1.5b@^1.0.0",
      baseSeedCid: seed15,
      quantProfile: "int4-g128",
      datasetShardCids: ["sha256:shard1"],
      triggerMode: "lazy_on_demand",
      requestedByUserId: userId,
    });
    assert.equal(lazy.created, true);
    assert.equal(lazy.derivation.trigger_mode, "lazy_on_demand");
    assert.equal(lazy.quota.publicExpertBuildsUsed, 2);

    // 4. Runnable btx-model consumes 1/1 free-tier public model quota; 2nd model is quota_blocked
    const m1 = enqueueBtxDerivation(db, {
      packageName: "@modelscript/propulsion-copilot",
      packageVersion: "1.0.0",
      btxKind: "btx-model",
      baseSeedPackage: "@modelscript/seed-0.6b@^1.0.0",
      baseSeedCid: seed06,
      quantProfile: "bipolar-1bit",
      requestedByUserId: userId,
    });
    assert.equal(m1.quotaBlocked, false);
    assert.equal(m1.derivation.is_runnable, 1);

    const m2 = enqueueBtxDerivation(db, {
      packageName: "@modelscript/propulsion-copilot-v2",
      packageVersion: "1.0.0",
      btxKind: "btx-model",
      baseSeedPackage: "@modelscript/seed-0.6b@^1.0.0",
      baseSeedCid: seed06,
      quantProfile: "ternary-1.58bit",
      requestedByUserId: userId,
    });
    assert.equal(m2.quotaBlocked, true);
    assert.equal(m2.derivation.status, "quota_blocked");

    const finalQuota = getBtxQuotaStatus(db, { userId });
    assert.equal(finalQuota.publicModelBuildsUsed, 1);
    assert.equal(finalQuota.publicModelBuildsLimit, 1);
  });
});
