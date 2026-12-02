// SPDX-License-Identifier: AGPL-3.0-or-later

import { SemanticTheoryCoordinator } from "@modelscript/runtime";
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
import { hasWorkspaceLinter, runWorkspaceLinterForDocument } from "../src/services/workspace-linter-dispatch.js";
import { applyStackedFaults, getFaultCatalogForLanguage } from "../src/utils/fault-catalog.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../../..");
const EXAMPLES_JSON = path.join(REPO_ROOT, "apps/docs/docs/.vitepress/theme/data/language-examples.generated.json");

interface GeneratedExample {
  slug: string;
  filename: string;
  code: string;
}

function assertNonEmptyLspRange(diag: Diagnostic, contextLabel: string): void {
  assert.ok(diag.range, `${contextLabel}: diagnostic must have a range`);
  const { start, end } = diag.range;
  assert.ok(start.line >= 0, `${contextLabel}: start.line must be >= 0 (got ${start.line})`);
  assert.ok(start.character >= 0, `${contextLabel}: start.character must be >= 0 (got ${start.character})`);
  const isNonEmpty = end.line > start.line || (end.line === start.line && end.character > start.character);
  assert.ok(
    isNonEmpty,
    `${contextLabel}: diagnostic range must be non-empty, got ${start.line}:${start.character}-${end.line}:${end.character} for "${diag.message}"`,
  );
}

function assertNonEmptyViolationLocation(
  v: {
    id?: string;
    message?: string;
    location?: { line?: number; column?: number; endLine?: number; endColumn?: number };
  },
  contextLabel: string,
): void {
  assert.ok(v.location, `${contextLabel}: violation '${v.id ?? v.message}' must include location`);
  const line = v.location.line ?? 0;
  const column = v.location.column ?? 0;
  const endLine = v.location.endLine ?? line;
  const endColumn = v.location.endColumn ?? column;
  assert.ok(line >= 1, `${contextLabel}: location.line must be >= 1 (got ${line})`);
  assert.ok(column >= 1, `${contextLabel}: location.column must be >= 1 (got ${column})`);
  const isNonEmpty = endLine > line || (endLine === line && endColumn > column);
  assert.ok(
    isNonEmpty,
    `${contextLabel}: violation '${v.id}' location must be non-empty, got ${line}:${column}-${endLine}:${endColumn}`,
  );
}

describe("Cross-cutting diagnostic & violation span regression across languages", () => {
  const examples = JSON.parse(fs.readFileSync(EXAMPLES_JSON, "utf8")) as GeneratedExample[];
  const exampleBySlug = new Map(examples.map((ex) => [ex.slug, ex]));

  const REPRESENTATIVE_SLUGS = [
    "modelica",
    "sysml2",
    "psse",
    "aspen",
    "gridlabd",
    "powerworld",
    "cellml",
    "dicom-rt",
    "doe2",
    "molfile",
    "dynamo",
    "ibis",
    "jedec",
    "plcopen",
    "lustre",
    "antimony",
    "urdf",
  ];

  it("ensures all workspace linter diagnostics emitted on faulted representative examples have non-empty LSP ranges", async () => {
    for (const slug of REPRESENTATIVE_SLUGS) {
      const ex = exampleBySlug.get(slug);
      assert.ok(ex, `Missing generated example for '${slug}'`);
      if (!hasWorkspaceLinter(slug)) continue;

      const catalog = getFaultCatalogForLanguage(slug);
      for (const fault of catalog) {
        const mutated = applyStackedFaults(slug, ex.code, [fault.id]);
        const uri = `file:///sandbox/${ex.filename}`;
        const diags: Diagnostic[] = [];
        await runWorkspaceLinterForDocument(slug, { [uri]: mutated.code }, uri, diags);
        for (const d of diags) {
          assertNonEmptyLspRange(d, `${slug}/${fault.id}`);
        }
      }
    }
  });

  it("ensures verifyAll emits non-empty locations and LSP ranges for faulted examples", async () => {
    const sentDiagnostics: Array<{ uri: string; diagnostics: Diagnostic[] }> = [];
    const handlers = new Map<string, (...args: any[]) => any>();
    const docsMap = new Map<string, TextDocument>();

    const mockConn: any = {
      onRequest: (m: string, h: (...args: any[]) => any) => handlers.set(m, h),
      sendDiagnostics: (p: { uri: string; diagnostics: Diagnostic[] }) => sentDiagnostics.push(p),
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
    const parserSvc: any = {
      sharedContext: undefined,
    };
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
    assert.ok(verifyAll, "modelscript/verifyAll handler should be registered");

    const verifySlugs = ["modelica", "sysml2", "psse", "cellml", "plcopen"];
    for (const slug of verifySlugs) {
      const ex = exampleBySlug.get(slug)!;
      const catalog = getFaultCatalogForLanguage(slug);
      for (const fault of catalog) {
        const mutated = applyStackedFaults(slug, ex.code, [fault.id]);
        const uri = `file:///sandbox/${ex.filename}`;
        docsMap.clear();
        docsMap.set(uri, TextDocument.create(uri, slug, 1, mutated.code));

        const beforeCount = sentDiagnostics.length;
        const report = await verifyAll({ uri, options: { all: true } });

        for (const [stageKey, st] of Object.entries<any>(report.stages ?? {})) {
          if (st?.passed !== false) continue;
          for (const v of st.violations ?? []) {
            assertNonEmptyViolationLocation(v, `verifyAll/${slug}/${fault.id}/${stageKey}`);
          }
        }

        for (const batch of sentDiagnostics.slice(beforeCount)) {
          for (const d of batch.diagnostics) {
            assertNonEmptyLspRange(d, `sendDiagnostics/${slug}/${fault.id}`);
          }
        }
      }
    }
  });
});
