// SPDX-License-Identifier: AGPL-3.0-or-later

import express from "express";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import request from "supertest";

process.env["NODE_ENV"] = "test";

const { LibraryDatabase } = await import("../src/database.js");
const { corpusRouter } = await import("../src/routes/corpus.js");
const { buildColumnarPayload, buildWebDatasetTar, compileCorpusRelease, exportCorpusRelease } =
  await import("../src/services/corpus-compiler.js");
const { recordProvenanceNode } = await import("../src/services/provenance-attribution.js");

function sha256Buf(buf: Buffer | string): string {
  return typeof buf === "string"
    ? crypto.createHash("sha256").update(buf, "utf8").digest("hex")
    : crypto.createHash("sha256").update(buf).digest("hex");
}

interface ParsedTarEntry {
  name: string;
  mode: string;
  size: number;
  mtime: string;
  checksum: number;
  computedChecksum: number;
  typeflag: string;
  magic: string;
  version: string;
  data: Buffer;
}

function parseUstarArchive(tarBuf: Buffer): ParsedTarEntry[] {
  assert.equal(tarBuf.length % 512, 0, "TAR archive length must be a multiple of 512 bytes");
  assert.ok(tarBuf.length >= 1024, "TAR archive must end with two 512-byte zero EOF blocks");

  const entries: ParsedTarEntry[] = [];
  let offset = 0;

  while (offset + 512 <= tarBuf.length) {
    const header = tarBuf.subarray(offset, offset + 512);
    if (header.every((b) => b === 0)) {
      // Verify remaining EOF padding is all zeros (at least 1024 zero bytes total)
      const remaining = tarBuf.subarray(offset);
      assert.ok(remaining.length >= 1024, "Must have at least two 512-byte zero EOF blocks");
      assert.ok(
        remaining.every((b) => b === 0),
        "EOF trailer blocks must be all zero",
      );
      break;
    }

    const name = header.subarray(0, 100).toString("utf8").replace(/\0.*$/, "");
    const mode = header.subarray(100, 108).toString("ascii").replace(/\0.*$/, "").trim();
    const sizeOctal = header.subarray(124, 136).toString("ascii").replace(/\0.*$/, "").trim();
    const mtime = header.subarray(136, 148).toString("ascii").replace(/\0.*$/, "").trim();
    const chksumOctal = header
      .subarray(148, 156)
      .toString("ascii")
      .replace(/[\0 ]+.*$/, "")
      .trim();
    const typeflag = String.fromCharCode(header[156]!);
    const magic = header.subarray(257, 263).toString("ascii");
    const version = header.subarray(263, 265).toString("ascii");

    assert.match(mode, /^[0-7]+$/, `Mode must be octal, got '${mode}'`);
    assert.match(sizeOctal, /^[0-7]+$/, `Size must be octal, got '${sizeOctal}'`);
    assert.match(mtime, /^[0-7]+$/, `Mtime must be octal, got '${mtime}'`);
    assert.match(chksumOctal, /^[0-7]+$/, `Checksum must be octal, got '${chksumOctal}'`);

    let computedChecksum = 0;
    for (let i = 0; i < 512; i++) {
      computedChecksum += i >= 148 && i < 156 ? 0x20 : header[i]!;
    }
    const checksum = parseInt(chksumOctal, 8);
    assert.equal(computedChecksum, checksum, `Header checksum mismatch for '${name}'`);
    assert.equal(magic, "ustar\0", `Expected POSIX USTAR magic for '${name}'`);
    assert.equal(version, "00", `Expected USTAR version '00' for '${name}'`);

    const size = parseInt(sizeOctal, 8);
    offset += 512;
    const data = tarBuf.subarray(offset, offset + size);
    assert.equal(data.length, size);

    const paddedSize = Math.ceil(size / 512) * 512;
    offset += paddedSize;

    entries.push({
      name,
      mode,
      size,
      mtime,
      checksum,
      computedChecksum,
      typeflag,
      magic,
      version,
      data,
    });
  }

  return entries;
}

function seedWikiArticle(
  db: InstanceType<typeof LibraryDatabase>,
  opts: {
    slug: string;
    title: string;
    domain: string;
    bodyMd: string;
    split?: string;
    tier?: string;
    license?: string;
  },
): void {
  const split = opts.split ?? "pretrain";
  const tier = opts.tier ?? "compiled";
  const license = opts.license ?? "CC-BY-SA-4.0";
  const commitSha = sha256Buf(`commit:${opts.slug}`).slice(0, 12);
  const contentSha = sha256Buf(opts.bodyMd);
  db.db
    .prepare(
      `INSERT INTO wiki_articles (
        slug, file_path, commit_sha, title, domain, body_md, split, tier,
        license, token_count, density_score, content_sha256
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      opts.slug,
      `wiki/${opts.slug}.md`,
      commitSha,
      opts.title,
      opts.domain,
      opts.bodyMd,
      split,
      tier,
      license,
      opts.bodyMd.split(/\s+/).length,
      0.95,
      contentSha,
    );
}

test("Corpus Distribution: WebDataset TAR, Columnar Export, Provenance & HTTP Headers", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "corpus-dist-test-"));
  const db = new LibraryDatabase(tmpDir);

  const app = express();
  app.use(express.json());
  app.use("/api/v1/corpus", corpusRouter(db));

  t.after(() => {
    try {
      db.db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup errors
    }
  });

  await t.test("1. buildWebDatasetTar produces valid 512-byte USTAR headers and readable .json/.txt members", () => {
    const sampleRows: Array<Record<string, unknown>> = [
      {
        id: "row-alpha",
        domain: "electrical",
        tokenCount: 42,
        text: "# Ohm Law\n\nV = I * R in resistive linear circuits.",
      },
      {
        id: "row-beta",
        domain: "thermal",
        tokenCount: 18,
        messages: [
          { role: "user", content: "What is Fourier conduction?" },
          { role: "assistant", content: "q = -k * grad(T)" },
        ],
      },
    ];

    const tarBuf = buildWebDatasetTar(sampleRows);
    const entries = parseUstarArchive(tarBuf);

    assert.equal(entries.length, 4);
    assert.deepEqual(
      entries.map((e) => e.name),
      ["000000.json", "000000.txt", "000001.json", "000001.txt"],
    );

    const parsedJson0 = JSON.parse(entries[0]!.data.toString("utf8")) as Record<string, unknown>;
    assert.equal(parsedJson0["id"], "row-alpha");
    assert.equal(parsedJson0["tokenCount"], 42);
    assert.equal(entries[1]!.data.toString("utf8"), "# Ohm Law\n\nV = I * R in resistive linear circuits.");

    const parsedJson1 = JSON.parse(entries[2]!.data.toString("utf8")) as Record<string, unknown>;
    assert.equal(parsedJson1["id"], "row-beta");
    assert.ok(entries[3]!.data.toString("utf8").includes("What is Fourier conduction?"));
    assert.ok(entries[3]!.data.toString("utf8").includes("q = -k * grad(T)"));
  });

  seedWikiArticle(db, {
    slug: "electrical/thevenin",
    title: "Thevenin Equivalent",
    domain: "electrical",
    bodyMd: "Any linear bilateral two-terminal network can be replaced by a voltage source and series impedance.",
  });
  seedWikiArticle(db, {
    slug: "electrical/norton",
    title: "Norton Equivalent",
    domain: "electrical",
    bodyMd: "Dual of Thevenin using a current source in parallel with an equivalent impedance.",
  });

  const compiled = compileCorpusRelease(db, {
    packageName: "@modelscript/dist-electrical",
    version: "1.0.0",
    phase: "pretrain",
    domains: ["electrical"],
    minTier: "compiled",
  });
  const releaseId = compiled.release.id;

  await t.test("4. compileCorpusRelease records provenanceCid inside artifact_manifest_json", () => {
    const rawRow = db.db.prepare(`SELECT artifact_manifest_json FROM corpus_releases WHERE id = ?`).get(releaseId) as
      { artifact_manifest_json: string } | undefined;

    assert.ok(rawRow, "Release row must exist in corpus_releases");
    const parsedManifest = JSON.parse(rawRow.artifact_manifest_json) as Record<string, unknown>;
    const provenanceCid = parsedManifest["provenanceCid"];
    assert.equal(typeof provenanceCid, "string", "provenanceCid must be stored in artifact_manifest_json");
    assert.match(String(provenanceCid), /^cid:msx:[a-f0-9]+$/);

    const provNode = db.db
      .prepare(`SELECT cid, node_kind, ref_id FROM provenance_nodes WHERE cid = ?`)
      .get(String(provenanceCid)) as { cid: string; node_kind: string; ref_id: string } | undefined;
    assert.ok(provNode, "Provenance node must exist in provenance_nodes table");
    assert.equal(provNode.node_kind, "dataset-shard");
    assert.equal(provNode.ref_id, releaseId);
  });

  await t.test("2. GET /export?format=webdataset returns application/x-tar + exact X-Corpus-Sha256", async () => {
    const res = await request(app)
      .get(`/api/v1/corpus/releases/${releaseId}/export?format=webdataset`)
      .buffer(true)
      .parse((resStream, callback) => {
        const chunks: Buffer[] = [];
        resStream.on("data", (chunk: Buffer) => chunks.push(chunk));
        resStream.on("end", () => callback(null, Buffer.concat(chunks)));
      });

    assert.equal(res.status, 200);
    assert.match(String(res.headers["content-type"]), /^application\/x-tar/);
    assert.match(String(res.headers["content-disposition"]), /^attachment; filename=".*\.tar"$/);

    const bodyBuf = res.body as Buffer;
    assert.ok(Buffer.isBuffer(bodyBuf), "Response body must be a Buffer");

    const expectedSha = sha256Buf(bodyBuf);
    assert.equal(res.headers["x-corpus-sha256"], expectedSha);

    const entries = parseUstarArchive(bodyBuf);
    assert.equal(entries.length, 4);
    const firstJson = JSON.parse(entries[0]!.data.toString("utf8")) as Record<string, unknown>;
    assert.equal(firstJson["slug"], "electrical/norton");
    assert.ok(entries[1]!.data.toString("utf8").includes("Norton Equivalent"));
  });

  await t.test("3. format=columnar returns valid columnar schema & arrays + exact X-Corpus-Sha256", async () => {
    const directPayload = buildColumnarPayload(compiled.rows);
    assert.equal(directPayload.format, "modelscript.columnar.v1");
    assert.equal(directPayload.rowCount, 2);
    assert.ok(Array.isArray(directPayload.schema));
    assert.ok(directPayload.schema.some((f) => f.name === "id" && f.type === "string"));
    assert.ok(directPayload.schema.some((f) => f.name === "tokenCount" && f.type === "int64"));
    assert.equal(directPayload.columns["id"]?.length, 2);

    const res = await request(app).get(`/api/v1/corpus/releases/${releaseId}/export?format=columnar`).buffer(true);

    assert.equal(res.status, 200);
    assert.match(String(res.headers["content-type"]), /^application\/json/);

    const rawWireSha = sha256Buf(res.text);
    assert.equal(res.headers["x-corpus-sha256"], rawWireSha);

    const body = res.body as {
      format: string;
      rowCount: number;
      schema: Array<{ name: string; type: string }>;
      columns: Record<string, unknown[]>;
    };
    assert.equal(body.format, "modelscript.columnar.v1");
    assert.equal(body.rowCount, 2);
    assert.deepEqual(body.columns["id"], ["electrical/norton", "electrical/thevenin"]);

    // Verify X-Corpus-Sha256 is also emitted consistently for jsonl, manifest, and lockfile
    for (const fmt of ["jsonl", "manifest", "lockfile"] as const) {
      const exp = exportCorpusRelease(db, releaseId, { format: fmt });
      assert.ok(exp);
      const httpRes = await request(app).get(`/api/v1/corpus/releases/${releaseId}/export?format=${fmt}`);
      assert.equal(httpRes.status, 200);
      assert.equal(httpRes.headers["x-corpus-sha256"], exp.sha256);
      assert.equal(httpRes.headers["x-corpus-sha256"], sha256Buf(httpRes.text));
    }
  });

  await t.test(
    "5. GET /contributors/:username returns accurate stats, earnings, and recentQaThreads for seeded user",
    async () => {
      const contributor = db.createUser("corpus_contributor", "corpus_contributor@modelscript.test", "hash");
      const userId = contributor.id;

      // Seed 2 Q&A threads (1 graduated, 1 open)
      db.db
        .prepare(
          `INSERT INTO qa_threads (id, domain, title, body_md, status, author_id, upvotes)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          "qa-contrib-1",
          "electrical",
          "Kirchhoff voltage loop sign",
          "How to orient loops?",
          "graduated",
          userId,
          7,
        );
      db.db
        .prepare(
          `INSERT INTO qa_threads (id, domain, title, body_md, status, author_id, upvotes)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .run("qa-contrib-2", "thermal", "Transient heat capacity", "How to size thermal mass?", "open", userId, 3);

      // Seed 2 Q&A answers (1 compiler verified, 1 unverified)
      db.db
        .prepare(
          `INSERT INTO qa_answers (id, thread_id, body_md, author_id, is_compiler_verified)
           VALUES (?, ?, ?, ?, ?)`,
        )
        .run("ans-contrib-1", "qa-contrib-1", "Sum of voltage drops equals zero.", userId, 1);
      db.db
        .prepare(
          `INSERT INTO qa_answers (id, thread_id, body_md, author_id, is_compiler_verified)
           VALUES (?, ?, ?, ?, ?)`,
        )
        .run("ans-contrib-2", "qa-contrib-2", "Use C * der(T) = Q_flow.", userId, 0);

      // Seed 2 provenance nodes (1 source-commit, 1 verified-fix)
      recordProvenanceNode(db, {
        nodeKind: "source-commit",
        refId: "commit-abc123",
        authorUserId: userId,
      });
      recordProvenanceNode(db, {
        nodeKind: "verified-fix",
        refId: "qa-contrib-1",
        authorUserId: userId,
      });

      // Seed 1 royalty payout in attribution_royalty_ledger
      db.db
        .prepare(
          `INSERT INTO attribution_royalty_ledger (recipient_user_id, artifact_cid, reason, amount_credits, metadata_json)
           VALUES (?, ?, 'model_royalty', ?, '{}')`,
        )
        .run(userId, "cid:msx:test-artifact-1", 12.5);

      const res = await request(app).get(`/api/v1/corpus/contributors/${contributor.username}`);
      assert.equal(res.status, 200);

      const body = res.body as {
        username: string;
        userId: number;
        stats: {
          wikiContributions: number;
          qaThreads: number;
          verifiedAnswers: number;
          graduatedSft: number;
          provenanceNodes: number;
        };
        earnings: {
          userId: number;
          totalEarnedCredits: number;
          byReason: Record<string, number>;
          recentPayouts: unknown[];
        };
        recentQaThreads: Array<{ id: string; title: string; status: string }>;
      };

      assert.equal(body.username, "corpus_contributor");
      assert.equal(body.userId, userId);
      assert.equal(body.stats.qaThreads, 2);
      assert.equal(body.stats.verifiedAnswers, 1);
      assert.equal(body.stats.graduatedSft, 1);
      assert.equal(body.stats.provenanceNodes, 2);
      assert.equal(body.stats.wikiContributions, 1);

      assert.equal(body.earnings.userId, userId);
      assert.equal(body.earnings.totalEarnedCredits, 12.5);
      assert.equal(body.earnings.byReason["model_royalty"], 12.5);
      assert.equal(body.earnings.recentPayouts.length, 1);

      assert.equal(body.recentQaThreads.length, 2);
      const threadIds = body.recentQaThreads.map((row) => row.id).sort();
      assert.deepEqual(threadIds, ["qa-contrib-1", "qa-contrib-2"]);

      // Unknown user returns 404
      const notFoundRes = await request(app).get("/api/v1/corpus/contributors/nonexistent_corpus_user");
      assert.equal(notFoundRes.status, 404);
    },
  );
});
