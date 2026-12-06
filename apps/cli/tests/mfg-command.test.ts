// SPDX-License-Identifier: AGPL-3.0-or-later

import AdmZip from "adm-zip";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { runMfgAction, uploadCalibratedOverlayBundle } from "../src/commands/mfg.js";
import { computePackageContentHash } from "../src/util/package-verify.js";
import { generateEd25519KeyPair } from "../src/util/signing.js";

describe("msx mfg CLI actions", () => {
  it("runs validate, simulate, optimize, uq, verify, distill, and export-ssp on reference plan", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "msx-mfg-cmd-"));
    try {
      const validateOut = runMfgAction({ action: "validate", target: "reference" });
      assert.equal(validateOut.exitCode, 0);
      assert.ok(validateOut.text.includes("validated"));

      const simOut = runMfgAction({ action: "simulate", target: "reference", fidelity: "L1-cosim" });
      assert.equal(simOut.exitCode, 0);
      assert.ok(simOut.text.includes("L1-cosim"));

      const optOut = runMfgAction({ action: "optimize", target: "reference" });
      assert.equal(optOut.exitCode, 0);
      assert.ok(optOut.text.includes("Pareto front"));

      const uqOut = runMfgAction({ action: "uq", target: "reference", samples: 15, seed: 7 });
      assert.equal(uqOut.exitCode, 0);
      assert.ok(uqOut.text.includes("15 samples"));

      const verifyOut = runMfgAction({ action: "verify", target: "reference", fidelity: "L1-cosim" });
      assert.equal(verifyOut.exitCode, 0);
      assert.ok(verifyOut.text.includes("Formal safety verification passed"));

      const surrogatePath = path.join(tmpDir, "surrogate.json");
      const distillOut = runMfgAction({ action: "distill", target: "reference", out: surrogatePath });
      assert.equal(distillOut.exitCode, 0);
      assert.equal(fs.existsSync(surrogatePath), true);
      const distilledJson = JSON.parse(fs.readFileSync(surrogatePath, "utf-8")) as {
        weights: { featureNames: string[] };
      };
      assert.ok(distilledJson.weights.featureNames.length > 0);

      const sspPath = path.join(tmpDir, "plan.ssd");
      const sspOut = runMfgAction({ action: "export-ssp", target: "reference", out: sspPath });
      assert.equal(sspOut.exitCode, 0);
      assert.equal(fs.existsSync(sspPath), true);
      const xml = fs.readFileSync(sspPath, "utf-8");
      assert.ok(xml.includes("<ssd:SystemStructureDescription"));

      const compileDir = path.join(tmpDir, "compiled");
      const compileOut = runMfgAction({
        action: "compile",
        target: "reference",
        compileTarget: "all",
        out: compileDir,
      });
      assert.equal(compileOut.exitCode, 0);
      assert.equal(fs.existsSync(path.join(compileDir, "ti64-bracket-lpbf-ht-cnc.nc")), true);
      assert.equal(fs.existsSync(path.join(compileDir, "ti64-bracket-lpbf-ht-cnc.plcopen.xml")), true);
      assert.equal(fs.existsSync(path.join(compileDir, "ti64-bracket-lpbf-ht-cnc.ros2.json")), true);
      assert.equal(fs.existsSync(path.join(compileDir, "ti64-bracket-lpbf-ht-cnc.qif.xml")), true);
      assert.equal(fs.existsSync(path.join(compileDir, "ti64-bracket-lpbf-ht-cnc.aas.json")), true);
      assert.equal(fs.existsSync(path.join(compileDir, "ti64-bracket-lpbf-ht-cnc.aasx")), true);

      const overlayPath = path.join(tmpDir, "calibrated-overlay.yaml");
      const calOut = runMfgAction({
        action: "calibrate",
        target: "reference",
        out: overlayPath,
      });
      assert.equal(calOut.exitCode, 0);
      assert.equal(fs.existsSync(overlayPath), true);
      const overlayYaml = fs.readFileSync(overlayPath, "utf-8");
      assert.ok(overlayYaml.includes("-calibrated"));
      assert.ok(overlayYaml.includes("machinabilityIndex"));

      const publishDir = path.join(tmpDir, "published");
      fs.mkdirSync(publishDir, { recursive: true });
      const pubOverlayPath = path.join(publishDir, "calibrated-overlay.yaml");
      const auditOutPath = path.join(publishDir, "calibration-audit.json");
      const keyPair = generateEd25519KeyPair("test-mfg-cal");
      const pubCalOut = runMfgAction({
        action: "calibrate",
        target: "reference",
        out: pubOverlayPath,
        publishOverlay: true,
        sign: true,
        key: keyPair.privateKeyPem,
        auditOut: auditOutPath,
      });
      assert.equal(pubCalOut.exitCode, 0);
      assert.equal(fs.existsSync(pubOverlayPath), true);
      assert.equal(fs.existsSync(auditOutPath), true);

      const auditJson = JSON.parse(fs.readFileSync(auditOutPath, "utf-8")) as {
        timestamp: string;
        basePackage: { name: string; version: string };
        overlayPackage: { name: string; version: string };
        calibratedDeltas: Array<{ metric: string }>;
        twinAlarms: unknown[];
        complianceStandards: string[];
        contentHash: string;
        bundlePath: string;
        signature?: string;
      };
      assert.ok(auditJson.timestamp.length > 0);
      assert.ok(auditJson.overlayPackage.name.endsWith("-calibrated"));
      assert.deepEqual(auditJson.complianceStandards, ["21-CFR-Part-11", "AS9100"]);
      assert.ok(auditJson.contentHash.startsWith("sha256:"));
      assert.ok(auditJson.signature && auditJson.signature.length > 0);
      assert.equal(fs.existsSync(auditJson.bundlePath), true);
      assert.ok(auditJson.bundlePath.endsWith(".msx.zip"));

      const zipBuf = fs.readFileSync(auditJson.bundlePath);
      assert.equal(computePackageContentHash(zipBuf), auditJson.contentHash);
      const zip = new AdmZip(zipBuf);
      const entryNames = zip.getEntries().map((e) => e.entryName);
      assert.ok(entryNames.includes("modelscript.yaml"));
      assert.ok(entryNames.includes("calibration-audit.json"));
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("uploads calibrated overlay bundles via PUT with SHA-256 and signature headers", async () => {
    let capturedMethod: string | undefined;
    let capturedUrl: string | undefined;
    let capturedSha256: string | string[] | undefined;
    let capturedSignature: string | string[] | undefined;
    let capturedContentType: string | string[] | undefined;
    let capturedAuth: string | string[] | undefined;
    let capturedBody = Buffer.alloc(0);

    const server = http.createServer((req, res) => {
      capturedMethod = req.method;
      capturedUrl = req.url;
      capturedSha256 = req.headers["x-content-sha256"];
      capturedSignature = req.headers["x-package-signature"];
      capturedContentType = req.headers["content-type"];
      capturedAuth = req.headers["authorization"];

      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        capturedBody = Buffer.concat(chunks);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, published: "@myshop/ti-6al-4v-calibrated@0.1.0-cal.1" }));
      });
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));

    try {
      const addr = server.address();
      assert.ok(addr && typeof addr === "object");
      const apiUrl = `http://127.0.0.1:${addr.port}`;

      const zip = new AdmZip();
      zip.addFile("modelscript.yaml", Buffer.from("name: '@myshop/ti-6al-4v-calibrated'\n", "utf-8"));
      const zipBuffer = zip.toBuffer();
      const contentHash = computePackageContentHash(zipBuffer);
      const signature = "ed25519:deadbeefcafebabe";

      const result = await uploadCalibratedOverlayBundle({
        apiUrl,
        packageName: "@myshop/ti-6al-4v-calibrated",
        version: "0.1.0-cal.1",
        zipBuffer,
        contentHash,
        signature,
        token: "test-token-123",
      });

      assert.equal(result.ok, true);
      assert.equal(result.status, 200);
      assert.equal(result.url, `${apiUrl}/api/v1/packages/@myshop/ti-6al-4v-calibrated/0.1.0-cal.1`);
      assert.deepEqual(result.body, {
        ok: true,
        published: "@myshop/ti-6al-4v-calibrated@0.1.0-cal.1",
      });
      assert.equal(capturedMethod, "PUT");
      assert.equal(capturedUrl, "/api/v1/packages/@myshop/ti-6al-4v-calibrated/0.1.0-cal.1");
      assert.equal(capturedSha256, contentHash);
      assert.equal(capturedSignature, signature);
      assert.equal(capturedContentType, "application/zip");
      assert.equal(capturedAuth, "Bearer test-token-123");
      assert.equal(Buffer.compare(capturedBody, zipBuffer), 0);
    } finally {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
