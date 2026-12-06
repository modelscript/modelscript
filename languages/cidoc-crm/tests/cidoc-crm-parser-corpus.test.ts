// SPDX-License-Identifier: AGPL-3.0-or-later

import { createWasmParser } from "@modelscript/dsl/bindings";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  compileCidocCrmDocument,
  lintCidocCrmDocument,
  lowerCidocCrmCst,
  type GenericSyntaxNode,
} from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const { parser } = await createWasmParser(path.resolve(__dirname, "../dist/parser.wasm"));

const CRM_CORPUS: ReadonlyArray<{ id: string; src: string }> = [
  {
    id: "archaeological-excavation",
    src: `// Stratigraphic excavation record
prefix crm: <http://www.cidoc-crm.org/cidoc-crm/>;
timespan ts_dig edtf "1922-11-04/1923-02-16";
entity carter : E21_Person { label: "Howard Carter"; timespan: "1874/1939"; }
entity kv62 : E27_Site { label: "Tomb KV62"; }
entity valley_kings : E53_Place { label: "Valley of the Kings"; }
entity mask : E22_Human-Made_Object { label: "Funerary Mask"; }
entity dig_event : E7_Activity { label: "Excavation of KV62"; timespan: ts_dig; }
triple dig_event P14_carried_out_by carter;
triple dig_event P7_took_place_at valley_kings;
triple kv62 P53_has_former_or_current_location valley_kings;
triple mask P53_has_former_or_current_location valley_kings;`,
  },
  {
    id: "museum-acquisition-custody",
    src: `prefix crm: <http://www.cidoc-crm.org/cidoc-crm/>;
entity louvre : E39_Actor { label: "Musée du Louvre"; }
entity king_francis : E21_Person { label: "Francis I"; timespan: "1494/1547"; }
entity mona : E22_Human-Made_Object { label: "La Joconde"; }
entity acq : E8_Acquisition { timespan: "1518"; }
triple acq P24_transferred_title_of mona;
triple acq P22_transferred_title_to king_francis;
triple acq P23_transferred_title_from king_francis;
triple mona P52_has_current_owner louvre;`,
  },
  {
    id: "lrmoo-bibliographic-chain",
    src: `prefix lrmoo: <http://iflastandards.info/ns/lrm/lrmoo/>;
entity homer : E21_Person { label: "Homer"; timespan: "-0800/-0700"; }
entity iliad_work : F1_Work { label: "Iliad"; }
entity iliad_grc : F2_Expression { label: "Ancient Greek Text"; }
entity venetus_a : F5_Item { label: "Marcianus Graecus Z. 454"; }
entity ed_1488 : F3_Manifestation { label: "Editio Princeps (Florence, 1488)"; }
entity creation_w : F27_Work_Creation { timespan: "-0750"; }
triple creation_w R16_initiated iliad_work;
triple creation_w P14_carried_out_by homer;
triple iliad_work R3_is_realised_in iliad_grc;
triple ed_1488 R4_embodies iliad_grc;
triple venetus_a R7_exemplifies ed_1488;`,
  },
  {
    id: "epigraphic-inscription",
    src: `entity stele : E22_Human-Made_Object { label: "Rosetta Stone"; }
entity decree : E34_Inscription { label: "Memphis Decree"; }
entity dim_h : E54_Dimension { label: "112.3 cm"; }
entity meas : E16_Measurement { timespan: "1999"; }
triple stele P43_has_dimension dim_h;
triple dim_h P90_has_value 112.3;
triple meas P16_used_specific_object stele;
triple decree P129_is_about stele;`,
  },
  {
    id: "multi-actor-modification",
    src: `entity chapel : E22_Human-Made_Object { label: "Sistine Chapel Ceiling"; }
entity michelangelo : E21_Person { label: "Michelangelo"; timespan: "1475/1564"; }
entity restoration : E11_Modification { label: "20th-century cleaning"; timespan: "1980/1994"; }
entity orig_paint : E12_Production { label: "Original fresco painting"; timespan: "1508/1512"; }
triple orig_paint P108_has_produced chapel;
triple orig_paint P14_carried_out_by michelangelo;
triple restoration P31_has_modified chapel;`,
  },
];

describe("CIDOC-CRM / LRMoo WASM GLR Parser Corpus Tests (@modelscript/cidoc-crm)", () => {
  it("parses all 5 cultural heritage corpus documents cleanly with zero diagnostics", () => {
    for (const entry of CRM_CORPUS) {
      const tree = parser.parse(entry.src);
      const root = tree.rootNode as unknown as GenericSyntaxNode;
      const hasErr = typeof root.hasError === "function" ? root.hasError() : Boolean(root.hasError);
      assert.equal(hasErr, false, `Unexpected parse error in ${entry.id}`);

      const diags = lintCidocCrmDocument(root, entry.src);
      assert.deepEqual(diags, [], `Unexpected diagnostics in ${entry.id}: ${JSON.stringify(diags)}`);

      const compiled = compileCidocCrmDocument(entry.src);
      assert.deepEqual(compiled.diagnostics, []);
      assert.ok(compiled.document.entities.length >= 3);
    }
  });

  it("parses bundled leonardo-mona-lisa.crm and a 60-entity provenance graph cleanly", () => {
    const example = fs.readFileSync(path.resolve(__dirname, "../examples/leonardo-mona-lisa.crm"), "utf-8");
    const exTree = parser.parse(example);
    assert.deepEqual(lintCidocCrmDocument(exTree.rootNode as unknown as GenericSyntaxNode, example), []);

    const lines: string[] = [
      'entity curator : E21_Person { label: "Curator"; timespan: "1950/2030"; }',
      'entity museum : E53_Place { label: "Gallery Wing"; }',
    ];
    for (let i = 1; i <= 30; i++) {
      lines.push(`entity obj_${i} : E22_Human-Made_Object { label: "Artifact #${i}"; }`);
      lines.push(`entity prod_${i} : E12_Production { timespan: "1990/2000"; }`);
      lines.push(`triple prod_${i} P108_has_produced obj_${i};`);
      lines.push(`triple prod_${i} P14_carried_out_by curator;`);
      lines.push(`triple prod_${i} P7_took_place_at museum;`);
    }
    const bigSrc = lines.join("\n");
    const tree = parser.parse(bigSrc);
    const root = tree.rootNode as unknown as GenericSyntaxNode;
    assert.deepEqual(lintCidocCrmDocument(root, bigSrc), []);

    const doc = lowerCidocCrmCst(root, bigSrc);
    assert.equal(doc.entities.length, 62);
    assert.equal(doc.triples.length, 90);
  });
});
