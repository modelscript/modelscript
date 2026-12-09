// SPDX-License-Identifier: AGPL-3.0-or-later

import { lintAutosarModel, parseArxml } from "@modelscript/autosar";
import { lintDbc, parseDbc } from "@modelscript/can-dbc";
import {
  evaluateGenericDigitalThread,
  SemanticTheoryCoordinator,
  type GenericWorkspaceFile,
} from "@modelscript/runtime";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import type { Diagnostic } from "vscode-languageserver";
import { TextDocument } from "vscode-languageserver-textdocument";
import { registerAnalysisEndpoints } from "../src/handlers/analysisEndpoints.js";
import { DocumentManager } from "../src/services/document-manager.js";
import { ValidationService } from "../src/services/validation-service.js";
import { applyStackedFaults, getFaultCatalogForDocument } from "../src/utils/fault-catalog.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../../..");
const EXAMPLES_JSON = path.join(REPO_ROOT, "apps/docs/docs/.vitepress/theme/data/language-examples.generated.json");

interface GeneratedExample {
  slug: string;
  filename: string;
  code: string;
  companionFiles?: Array<{ filename: string; langSlug: string; code: string }>;
}

describe("800V EV Dual-Motor Torque Vectoring Landing-Page Workspace E2E", () => {
  const examples = JSON.parse(fs.readFileSync(EXAMPLES_JSON, "utf8")) as GeneratedExample[];
  const autosarEx = examples.find((e) => e.slug === "autosar");
  const canDbcEx = examples.find((e) => e.slug === "can-dbc");

  it("includes the full 4-file EV digital thread + README.md under both autosar and can-dbc", () => {
    assert.ok(autosarEx, "Missing autosar example");
    assert.equal(autosarEx.filename, "TorqueVectoringComposition.arxml");
    const autosarCompanions = (autosarEx.companionFiles ?? []).map((c) => c.filename);
    for (const expected of ["ev_chassis_fd.dbc", "EvTorqueVectoring.mo", "ev_torque_safety.sysml", "README.md"]) {
      assert.ok(autosarCompanions.includes(expected), `autosar missing companion '${expected}'`);
    }

    assert.ok(canDbcEx, "Missing can-dbc example");
    assert.equal(canDbcEx.filename, "ev_chassis_fd.dbc");
    const dbcCompanions = (canDbcEx.companionFiles ?? []).map((c) => c.filename);
    for (const expected of [
      "TorqueVectoringComposition.arxml",
      "EvTorqueVectoring.mo",
      "ev_torque_safety.sysml",
      "README.md",
    ]) {
      assert.ok(dbcCompanions.includes(expected), `can-dbc missing companion '${expected}'`);
    }
  });

  it("passes standalone AUTOSAR and CAN-FD DBC parsers/linters with zero errors", () => {
    assert.ok(autosarEx);
    const byName = new Map((autosarEx.companionFiles ?? []).map((c) => [c.filename, c]));

    const arxmlDiags = lintAutosarModel(parseArxml(autosarEx.code));
    assert.equal(
      arxmlDiags.length,
      0,
      `TorqueVectoringComposition.arxml lint diagnostics: ${arxmlDiags.map((d) => `[${d.code}] ${d.message}`).join("; ")}`,
    );

    const dbcDoc = parseDbc(byName.get("ev_chassis_fd.dbc")!.code);
    const dbcErrs = lintDbc(dbcDoc).filter((d) => d.severity === "error");
    assert.equal(
      dbcErrs.length,
      0,
      `ev_chassis_fd.dbc lint errors: ${dbcErrs.map((d) => `[${d.code}] ${d.message}`).join("; ")}`,
    );
  });

  it("verifies nominal SAT and breaks the digital thread for every contextual EV dropdown fault", () => {
    assert.ok(autosarEx);
    const wsFiles: GenericWorkspaceFile[] = [
      {
        uri: `file:///sandbox/${autosarEx.filename}`,
        fileName: autosarEx.filename,
        content: autosarEx.code,
        lang: "autosar",
      },
      ...(autosarEx.companionFiles ?? [])
        .filter((cf) => !cf.filename.endsWith(".md"))
        .map((cf) => ({
          uri: `file:///sandbox/${cf.filename}`,
          fileName: cf.filename,
          content: cf.code,
          lang: cf.langSlug,
        })),
    ];

    const nominal = evaluateGenericDigitalThread(wsFiles);
    assert.equal(
      nominal.isSat,
      true,
      `Expected nominal SAT, got: ${nominal.conflicts.map((c) => c.explanation).join("; ")}`,
    );

    const contextualChecks: Array<{
      fileName: string;
      faultId: string;
      expectThreadUnsat?: boolean;
      expectDbcLint?: string;
      expectAutosarLint?: string;
    }> = [
      {
        fileName: "ev_chassis_fd.dbc",
        faultId: "ev-dbc-bit-truncation",
        expectThreadUnsat: true,
        expectDbcLint: "M9611",
      },
      {
        fileName: "ev_chassis_fd.dbc",
        faultId: "ev-dbc-drop-e2e-crc",
        expectThreadUnsat: false,
        expectDbcLint: "M9612",
      },
      { fileName: "ev_chassis_fd.dbc", faultId: "ev-dbc-scale-drift", expectThreadUnsat: true },
      { fileName: "TorqueVectoringComposition.arxml", faultId: "ev-arxml-period-overrun", expectThreadUnsat: true },
      {
        fileName: "TorqueVectoringComposition.arxml",
        faultId: "ev-arxml-wcet-breach",
        expectThreadUnsat: true,
        expectAutosarLint: "M7405",
      },
      {
        fileName: "TorqueVectoringComposition.arxml",
        faultId: "ev-arxml-torque-constr-drift",
        expectThreadUnsat: true,
      },
      { fileName: "EvTorqueVectoring.mo", faultId: "ev-mo-torque-spike", expectThreadUnsat: true },
      { fileName: "ev_torque_safety.sysml", faultId: "ev-sysml-latency-tighten", expectThreadUnsat: true },
    ];

    for (const chk of contextualChecks) {
      const idx = wsFiles.findIndex((f) => f.fileName === chk.fileName);
      assert.ok(idx >= 0, `Missing ${chk.fileName}`);
      const target = wsFiles[idx]!;
      const catalog = getFaultCatalogForDocument(target.lang!, target.content);
      assert.ok(
        catalog.some((f) => f.id === chk.faultId),
        `Expected contextual fault '${chk.faultId}' on ${chk.fileName}`,
      );

      const mutated = applyStackedFaults(target.lang!, target.content, [chk.faultId]);
      assert.notEqual(mutated.code, target.content, `Fault '${chk.faultId}' did not mutate ${chk.fileName}`);

      if (chk.expectThreadUnsat) {
        const nextWs = wsFiles.map((f, i) => (i === idx ? { ...f, content: mutated.code } : f));
        const res = evaluateGenericDigitalThread(nextWs);
        assert.equal(res.isSat, false, `Expected UNSAT after injecting '${chk.faultId}' on ${chk.fileName}`);
      }
      if (chk.expectDbcLint) {
        const diags = lintDbc(parseDbc(mutated.code));
        assert.ok(
          diags.some((d) => d.code === chk.expectDbcLint),
          `Expected DBC lint ${chk.expectDbcLint} after injecting '${chk.faultId}'`,
        );
      }
      if (chk.expectAutosarLint) {
        const diags = lintAutosarModel(parseArxml(mutated.code));
        assert.ok(
          diags.some((d) => d.code === chk.expectAutosarLint),
          `Expected AUTOSAR lint ${chk.expectAutosarLint} after injecting '${chk.faultId}'`,
        );
      }
    }
  });

  it("runs LSP modelscript/verifyAll and catches same-length manual edits (12 -> 10 bits)", async () => {
    assert.ok(autosarEx);
    const sentDiagnostics = new Map<string, Diagnostic[]>();
    const handlers = new Map<string, (...args: any[]) => any>();
    const docsMap = new Map<string, TextDocument>();

    const mockConn: any = {
      onRequest: (m: string, h: (...args: any[]) => any) => handlers.set(m, h),
      sendDiagnostics: (p: { uri: string; diagnostics: Diagnostic[] }) => sentDiagnostics.set(p.uri, p.diagnostics),
      sendNotification: () => {},
      console: { info: () => {}, warn: () => {}, error: () => {}, log: () => {} },
    };
    const mockDocs: any = {
      get: (u: string) => docsMap.get(u),
      all: () => Array.from(docsMap.values()),
    };
    const docMgr = new DocumentManager(mockDocs, () => null as any);
    const coordinator = new SemanticTheoryCoordinator();
    const wsMgr: any = {
      getDocument: (u: string) => docsMap.get(u),
      getQueryEngine: () => undefined,
      unifiedWorkspace: undefined,
      coordinator,
      getCoordinator: () => coordinator,
    };
    const parserSvc: any = { sharedContext: undefined };
    const valSvc = new ValidationService(mockConn, docMgr, wsMgr, parserSvc);

    registerAnalysisEndpoints({
      connection: mockConn,
      documents: mockDocs,
      documentManager: docMgr,
      workspaceManager: wsMgr,
      parserService: parserSvc,
      validationService: valSvc,
    } as any);

    const verifyAll = handlers.get("modelscript/verifyAll")!;
    assert.ok(verifyAll);

    const arxmlUri = `file:///sandbox/${autosarEx.filename}`;
    docsMap.set(arxmlUri, TextDocument.create(arxmlUri, "autosar", 1, autosarEx.code));
    for (const cf of autosarEx.companionFiles ?? []) {
      if (cf.filename.endsWith(".md")) continue;
      const uri = `file:///sandbox/${cf.filename}`;
      docsMap.set(uri, TextDocument.create(uri, cf.langSlug, 1, cf.code));
    }

    const nominalReport = await verifyAll({ uri: arxmlUri, options: { all: true } });
    assert.equal(
      nominalReport.polyglotDigitalThread?.isSat,
      true,
      `Expected LSP verifyAll polyglotDigitalThread.isSat=true, got: ${nominalReport.polyglotDigitalThread?.summaryText}`,
    );
    assert.equal(nominalReport.polyglotDigitalThread?.fileCount, 4);

    // Same-length manual edit in middle of file: 0|12@1+ -> 0|10@1+
    const dbcUri = "file:///sandbox/ev_chassis_fd.dbc";
    const dbcOrig = docsMap.get(dbcUri)!.getText();
    const dbcManualEdit = dbcOrig.replace("0|12@1+", "0|10@1+");
    assert.equal(dbcManualEdit.length, dbcOrig.length);
    docsMap.set(dbcUri, TextDocument.create(dbcUri, "can-dbc", 2, dbcManualEdit));

    const faultedReport = await verifyAll({ uri: arxmlUri, options: { all: true } });
    assert.equal(faultedReport.polyglotDigitalThread?.isSat, false);
    const dbcThreadDiags = (sentDiagnostics.get(dbcUri) ?? []).filter((d) => d.source === "modelscript-digital-thread");
    assert.ok(dbcThreadDiags.length >= 1, "Expected modelscript-digital-thread diagnostic pushed to ev_chassis_fd.dbc");
  });
});
