// SPDX-License-Identifier: AGPL-3.0-or-later

import type { SyntaxNode } from "@modelscript/dsl";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  applyStackedFaults,
  getFaultCatalogForLanguage,
  hasDedicatedFaultCatalog,
} from "../src/utils/fault-catalog.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../../..");
const LANGUAGES_JSON = path.join(REPO_ROOT, "apps/docs/docs/.vitepress/theme/data/languages.generated.json");
const EXAMPLES_JSON = path.join(REPO_ROOT, "apps/docs/docs/.vitepress/theme/data/language-examples.generated.json");

interface GeneratedLang {
  slug: string;
  name: string;
}

interface GeneratedExample {
  slug: string;
  filename: string;
  code: string;
}

describe("CST/Unparser Multi-Fault Catalog & Stacking Engine (All Languages)", () => {
  const allLanguages = JSON.parse(fs.readFileSync(LANGUAGES_JSON, "utf8")) as GeneratedLang[];
  const allExamples = JSON.parse(fs.readFileSync(EXAMPLES_JSON, "utf8")) as GeneratedExample[];
  const exampleBySlug = new Map(allExamples.map((ex) => [ex.slug, ex]));

  it("provides dedicated catalogs with >= 3 unique faults for every language plus modelscript", () => {
    const slugs = new Set<string>(["modelscript", ...allLanguages.map((l) => l.slug)]);
    for (const slug of slugs) {
      assert.equal(hasDedicatedFaultCatalog(slug), true, `Missing dedicated fault catalog for '${slug}'`);
      const catalog = getFaultCatalogForLanguage(slug);
      assert.ok(catalog.length >= 3, `Expected >= 3 faults for ${slug}, got ${catalog.length}`);
      const ids = new Set(catalog.map((f) => f.id));
      assert.equal(ids.size, catalog.length, `Duplicate fault IDs in ${slug}`);
    }
  });

  it("provides a clean fallback catalog for unknown custom dialects", () => {
    assert.equal(hasDedicatedFaultCatalog("custom_dsl_xyz"), false);
    const catalog = getFaultCatalogForLanguage("custom_dsl_xyz");
    assert.ok(catalog.length >= 3);
  });

  it("mutates every real language example and stacks all faults commutatively across all languages", () => {
    assert.ok(allExamples.length >= 173, `Expected >= 173 generated examples, got ${allExamples.length}`);
    assert.equal(
      allExamples.length,
      allLanguages.length,
      `Expected one example per language (${allLanguages.length}), got ${allExamples.length}`,
    );
    for (const ex of allExamples) {
      const catalog = getFaultCatalogForLanguage(ex.slug);

      // Every individual fault must mutate the clean example
      for (const f of catalog) {
        const single = applyStackedFaults(ex.slug, ex.code, [f.id]);
        assert.notEqual(
          single.code,
          ex.code,
          `Fault '${f.id}' in '${ex.slug}' (${ex.filename}) produced unchanged source`,
        );
        assert.equal(single.applied.length, 1, `Expected 1 applied fault for ${ex.slug}:${f.id}`);
      }

      // Stacking all faults in forward, reverse, and rotated order must be identical
      const idsForward = catalog.map((f) => f.id);
      const idsReverse = [...idsForward].reverse();
      const idsRotated = [...idsForward.slice(1), idsForward[0]!];

      const resForward = applyStackedFaults(ex.slug, ex.code, idsForward);
      const resReverse = applyStackedFaults(ex.slug, ex.code, idsReverse);
      const resRotated = applyStackedFaults(ex.slug, ex.code, idsRotated);

      assert.equal(resForward.code, resReverse.code, `Reverse stacking differed for ${ex.slug}`);
      assert.equal(resForward.code, resRotated.code, `Rotated stacking differed for ${ex.slug}`);
      assert.equal(
        resForward.applied.length,
        catalog.length,
        `Not all faults applied when stacked for ${ex.slug}: applied ${resForward.applied.length}/${catalog.length}`,
      );
    }
  });

  it("returns original code verbatim when faultIds is empty (clean reset)", () => {
    const modelicaEx = exampleBySlug.get("modelica")!;
    const res = applyStackedFaults("modelica", modelicaEx.code, []);
    assert.equal(res.code, modelicaEx.code);
    assert.equal(res.applied.length, 0);
    assert.equal(res.label, "");
  });

  it("uses streaming XML CST via CstDocumentSession/CstTransaction for XML dialects without explicit parser", () => {
    const urdfEx = exampleBySlug.get("urdf")!;
    const catalog = getFaultCatalogForLanguage("urdf");
    const res = applyStackedFaults(
      "urdf",
      urdfEx.code,
      catalog.map((f) => f.id),
    );
    assert.equal(res.applied.length, catalog.length);
    assert.ok(
      res.applied.every((a) => a.usedCst),
      "Expected URDF XML faults to resolve via XML CST",
    );
    const robotTag = urdfEx.code.match(/<robot\s+name="[^"]+">/)?.[0];
    assert.ok(robotTag && res.code.includes(robotTag), `Expected URDF output to retain ${robotTag}`);
    assert.ok(res.code.trimEnd().endsWith("</robot>"));
  });

  it("uses explicit WASM CST SyntaxNode and CstUnparser when rootNode is provided", () => {
    const code = `model RCLowPass
  parameter Real R = 1000.0;
  Real v;
equation
  der(v) = -v / R;
end RCLowPass;`;
    const eqStart = code.indexOf("equation");
    const eqEnd = code.indexOf("end RCLowPass;");

    const eqNode = {
      type: "equation_section",
      text: code.slice(eqStart, eqEnd),
      startIndex: eqStart,
      endIndex: eqEnd,
      children: [],
    } as unknown as SyntaxNode;

    const classNode = {
      type: "class_definition",
      text: code,
      startIndex: 0,
      endIndex: code.length,
      children: [eqNode],
    } as unknown as SyntaxNode;

    const res = applyStackedFaults(
      "modelica",
      code,
      ["overconstrained-dae", "contradictory-param-bounds", "type-mismatch-binding"],
      classNode,
    );
    assert.equal(res.applied.length, 3);
    assert.ok(
      res.applied.every((a) => a.usedCst),
      "Expected all 3 faults to resolve via CST",
    );
    assert.ok(res.code.includes("shoulderJoint.phi = 0.5;"));
    assert.ok(res.code.includes("parameter Real K_unsat(min = 50.0, max = 10.0)"));
    assert.ok(res.code.includes('parameter Real R_fault = "1000_ohm"'));
  });
});
