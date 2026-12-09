// SPDX-License-Identifier: AGPL-3.0-or-later

import { lintCSource } from "@modelscript/c";
import { lintDbc, parseDbc } from "@modelscript/can-dbc";
import {
  kicadBoardToPcbLayout,
  lintKiCadBoard,
  lintKiCadSchematic,
  parseKiCadBoard,
  parseKiCadSchematic,
} from "@modelscript/kicad";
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

describe("Smart Actuator SysML v2 Landing-Page Workspace E2E", () => {
  const examples = JSON.parse(fs.readFileSync(EXAMPLES_JSON, "utf8")) as GeneratedExample[];
  const sysmlEx = examples.find((e) => e.slug === "sysml2");

  it("includes SmartActuator.sysml and all 5 technical companion files + README.md", () => {
    assert.ok(sysmlEx, "Missing sysml2 example");
    assert.equal(sysmlEx.filename, "SmartActuator.sysml");
    const names = (sysmlEx.companionFiles ?? []).map((c) => c.filename);
    for (const expected of [
      "actuator.mo",
      "foc_shield.c",
      "inverter.kicad_sch",
      "inverter.kicad_pcb",
      "actuator_bus.dbc",
      "README.md",
    ]) {
      assert.ok(names.includes(expected), `Missing companion file '${expected}'`);
    }
  });

  it("passes standalone language parsers and linters with zero errors on every Smart Actuator file", () => {
    assert.ok(sysmlEx);
    const byName = new Map((sysmlEx.companionFiles ?? []).map((c) => [c.filename, c]));

    // 1. C99 FOC shield
    const cCode = byName.get("foc_shield.c")!.code;
    const cDiags = lintCSource(cCode).filter((d) => d.severity === "error");
    assert.equal(cDiags.length, 0, `foc_shield.c lint errors: ${cDiags.map((d) => d.message).join("; ")}`);

    // 2. KiCad 8 schematic & 3D PCB layout
    const schCode = byName.get("inverter.kicad_sch")!.code;
    const schDoc = parseKiCadSchematic(schCode);
    const schDiags = lintKiCadSchematic(schDoc);
    assert.equal(
      schDiags.length,
      0,
      `inverter.kicad_sch lint diagnostics: ${schDiags.map((d) => `[${d.code}] ${d.severity}: ${d.message}`).join("; ")}`,
    );

    const pcbCode = byName.get("inverter.kicad_pcb")!.code;
    const pcbDoc = parseKiCadBoard(pcbCode);
    const pcbDiags = lintKiCadBoard(pcbDoc);
    assert.equal(
      pcbDiags.length,
      0,
      `inverter.kicad_pcb lint diagnostics: ${pcbDiags.map((d) => `[${d.code}] ${d.severity}: ${d.message}`).join("; ")}`,
    );
    const pcbLayout = kicadBoardToPcbLayout(pcbDoc);
    assert.ok(pcbDoc.footprints.length >= 4, "Expected >= 4 KiCad PCB footprints");
    assert.ok(pcbLayout.pads.length >= 8, "Expected >= 8 lowered PCB pads for 3D PCBA view");

    // 3. CAN-FD DBC
    const dbcCode = byName.get("actuator_bus.dbc")!.code;
    const dbcDoc = parseDbc(dbcCode);
    const dbcErrs = lintDbc(dbcDoc).filter((d) => d.severity === "error");
    assert.equal(dbcErrs.length, 0, `actuator_bus.dbc lint errors: ${dbcErrs.map((d) => d.message).join("; ")}`);
  });

  it("verifies nominal SAT across all 6 files and catches all contextual Physical AI faults", () => {
    assert.ok(sysmlEx);
    const wsFiles: GenericWorkspaceFile[] = [
      {
        uri: `file:///sandbox/${sysmlEx.filename}`,
        fileName: sysmlEx.filename,
        content: sysmlEx.code,
        lang: "sysml2",
      },
      ...(sysmlEx.companionFiles ?? [])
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

    const contextualChecks: Array<{ fileName: string; faultId: string }> = [
      { fileName: "foc_shield.c", faultId: "hbridge-shoot-through" },
      { fileName: "foc_shield.c", faultId: "int16-torque-wraparound" },
      { fileName: "inverter.kicad_sch", faultId: "shunt-value-drift" },
      { fileName: "inverter.kicad_pcb", faultId: "shunt-value-drift" },
      { fileName: "actuator_bus.dbc", faultId: "can-scale-drift" },
      { fileName: "actuator.mo", faultId: "vla-torque-spike" },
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

      const nextWs = wsFiles.map((f, i) => (i === idx ? { ...f, content: mutated.code } : f));
      const res = evaluateGenericDigitalThread(nextWs);
      assert.equal(res.isSat, false, `Expected UNSAT after injecting '${chk.faultId}' on ${chk.fileName}`);
    }
  });

  it("runs LSP modelscript/verifyAll across all 6 open Smart Actuator documents and flags injected faults", async () => {
    assert.ok(sysmlEx);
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

    const sysmlUri = `file:///sandbox/${sysmlEx.filename}`;
    docsMap.set(sysmlUri, TextDocument.create(sysmlUri, "sysml2", 1, sysmlEx.code));
    for (const cf of sysmlEx.companionFiles ?? []) {
      if (cf.filename.endsWith(".md")) continue;
      const uri = `file:///sandbox/${cf.filename}`;
      docsMap.set(uri, TextDocument.create(uri, cf.langSlug, 1, cf.code));
    }

    const nominalReport = await verifyAll({ uri: sysmlUri, options: { all: true } });
    assert.equal(
      nominalReport.polyglotDigitalThread?.isSat,
      true,
      `Expected LSP verifyAll polyglotDigitalThread.isSat=true, got: ${nominalReport.polyglotDigitalThread?.summaryText}`,
    );
    assert.equal(nominalReport.polyglotDigitalThread?.fileCount, 6);

    const cUri = "file:///sandbox/foc_shield.c";
    const cOrig = docsMap.get(cUri)!.getText();
    const cFault = applyStackedFaults("c", cOrig, ["hbridge-shoot-through"]);
    docsMap.set(cUri, TextDocument.create(cUri, "c", 2, cFault.code));

    const faultedReport = await verifyAll({ uri: sysmlUri, options: { all: true } });
    assert.equal(faultedReport.polyglotDigitalThread?.isSat, false);
    const cThreadDiags = (sentDiagnostics.get(cUri) ?? []).filter((d) => d.source === "modelscript-digital-thread");
    assert.ok(cThreadDiags.length >= 1, "Expected modelscript-digital-thread diagnostic pushed to foc_shield.c");
  });
});
