// SPDX-License-Identifier: AGPL-3.0-or-later

import { collectWasmSyntaxErrors } from "@modelscript/dsl/bindings";
import assert from "node:assert/strict";
import test from "node:test";
import {
  MmcifErrorCode,
  executeMmcifAction,
  getMmcifDocumentSymbols,
  getMmcifHover,
  getMmcifWasmParser,
  getMmcifWasmPath,
  lintMmcif,
  lowerMmcifToDae,
  mmcifLanguage,
  parseMmcif,
  validateMmcif,
} from "../src/index.js";

const VALID_MMCIF = `data_1DEMO
# Minimal PDBx/mmCIF Structure
_entry.id   1DEMO

loop_
_entity.id
_entity.type
_entity.pdbx_description
1 polymer 'Alanine Dipeptide'

loop_
_chem_comp.id
_chem_comp.name
_chem_comp.type
ALA ALANINE 'L-peptide linking'
GLY GLYCINE 'peptide linking'

loop_
_struct_asym.id
_struct_asym.entity_id
A 1

loop_
_atom_site.group_PDB
_atom_site.id
_atom_site.type_symbol
_atom_site.label_atom_id
_atom_site.label_comp_id
_atom_site.label_asym_id
_atom_site.label_entity_id
_atom_site.label_seq_id
_atom_site.Cartn_x
_atom_site.Cartn_y
_atom_site.Cartn_z
_atom_site.occupancy
_atom_site.B_iso_or_equiv
ATOM 1 N N  ALA A 1 1  0.000  0.000  0.000 1.00 12.50
ATOM 2 C CA ALA A 1 1  1.458  0.000  0.000 1.00 11.20
ATOM 3 C C  GLY A 1 2  2.009  1.420  0.000 1.00 10.80
ATOM 4 O O  GLY A 1 2  1.280  2.400  0.000 1.00 13.10
`;

test("mmCIF Language & WASM Parser: exports grammar rules and instantiates WASM GLR parser tables", () => {
  assert.equal(mmcifLanguage.name, "mmcif");
  assert.ok(mmcifLanguage.fileExtensions?.includes(".cif"));
  assert.ok(mmcifLanguage.fileExtensions?.includes(".mmcif"));

  const ruleNames = Object.keys(mmcifLanguage.rules ?? {});
  for (const required of [
    "DataBlock",
    "LoopBlock",
    "DataItem",
    "DataBlockHeader",
    "LoopKeyword",
    "AtomSiteTag",
    "EntityTag",
    "ChemCompTag",
  ]) {
    assert.ok(ruleNames.includes(required), `Expected grammar rule ${required}`);
  }

  const wasmPath = getMmcifWasmPath();
  assert.ok(wasmPath.endsWith("parser.tables.bin") || wasmPath.endsWith("parser.wasm"));
  const parser = getMmcifWasmParser();
  assert.ok(parser && typeof parser.parse === "function", "Expected instantiated WASM GLR parser");
  const cifTree = parser.parse(VALID_MMCIF) as { rootNode?: unknown; delete?: () => void };
  assert.ok(cifTree);
  assert.deepEqual(collectWasmSyntaxErrors(cifTree.rootNode), []);
  cifTree.delete?.();
});

test("mmCIF Parser: parses data_ blocks, loop_ tables, _entity, _chem_comp, and _atom_site", () => {
  const doc = parseMmcif(VALID_MMCIF, "1demo.cif");

  assert.equal(doc.hasDataHeader, true);
  assert.equal(doc.entryId, "1DEMO");
  assert.equal(doc.dataBlocks.length, 1);
  assert.equal(doc.entities.length, 1);
  assert.equal(doc.entities[0]?.id, "1");
  assert.equal(doc.entities[0]?.description, "Alanine Dipeptide");
  assert.equal(doc.chemComps.length, 2);
  assert.equal(doc.chemComps[0]?.id, "ALA");
  assert.equal(doc.declaredChains.has("A"), true);

  assert.equal(doc.atoms.length, 4);
  assert.equal(doc.atoms[1]?.labelAtomId, "CA");
  assert.equal(doc.atoms[1]?.x, 1.458);
  assert.equal(doc.atoms[2]?.y, 1.42);
});

test("mmCIF Linter: valid structure produces zero diagnostics", () => {
  const doc = parseMmcif(VALID_MMCIF);
  const diags = lintMmcif(doc);
  assert.equal(diags.length, 0);
});

test("mmCIF Linter: detects missing data_ header, malformed coordinates, and unknown chain/entity refs", () => {
  const brokenMmcif = `# Missing data_ header
loop_
_entity.id
_entity.type
1 polymer

loop_
_struct_asym.id
_struct_asym.entity_id
A 1

loop_
_atom_site.id
_atom_site.type_symbol
_atom_site.label_atom_id
_atom_site.label_comp_id
_atom_site.label_asym_id
_atom_site.label_entity_id
_atom_site.Cartn_x
_atom_site.Cartn_y
_atom_site.Cartn_z
1 C CA ALA Z 99 1.000 2.000 3.000
2 N N  ALA A 1  BAD_X 2.000 3.000
`;
  const doc = parseMmcif(brokenMmcif);
  const diags = lintMmcif(doc);

  assert.ok(
    diags.some((d) => d.code === MmcifErrorCode.MISSING_DATA_HEADER.code),
    "Expected MISSING_DATA_HEADER",
  );
  assert.ok(
    diags.some((d) => d.code === MmcifErrorCode.MALFORMED_COORDINATE.code && d.message.includes("BAD_X")),
    "Expected MALFORMED_COORDINATE for BAD_X",
  );
  assert.ok(
    diags.some((d) => d.code === MmcifErrorCode.UNKNOWN_ENTITY_REF.code && d.message.includes("99")),
    "Expected UNKNOWN_ENTITY_REF for entity 99",
  );
  assert.ok(
    diags.some((d) => d.code === MmcifErrorCode.UNKNOWN_CHAIN_REF.code && d.message.includes("Z")),
    "Expected UNKNOWN_CHAIN_REF for chain Z",
  );
});

test("mmCIF DAE Lowering: lowers COM and radius of gyration into structurally square DAEBuilder", () => {
  const doc = parseMmcif(VALID_MMCIF);
  const dae = lowerMmcifToDae(doc, { modelName: "Demo1Dae" });

  assert.ok(dae.variables().length >= 15);
  assert.equal(dae.variables().length, dae.equations().length, "Expected structurally square DAE");

  assert.notEqual(dae.lookupVariable("com_x"), -1);
  assert.notEqual(dae.lookupVariable("com_y"), -1);
  assert.notEqual(dae.lookupVariable("com_z"), -1);
  assert.notEqual(dae.lookupVariable("R_g"), -1);
  assert.notEqual(dae.lookupVariable("R_g_sq"), -1);
  assert.notEqual(dae.lookupVariable("E_strain"), -1);
  assert.notEqual(dae.lookupVariable("M_total"), -1);
  assert.notEqual(dae.lookupVariable("N_atoms"), -1);

  const rgVarIdx = dae.lookupVariable("R_g");
  const rgStart = dae.variables()[rgVarIdx]?.start ?? 0;
  assert.ok(rgStart > 0.5 && rgStart < 3.0, `Expected realistic R_g for peptide fragment, got ${rgStart}`);
});

test("mmCIF LSP: validateMmcif, getMmcifDocumentSymbols, getMmcifHover, and executeMmcifAction", async () => {
  assert.equal(validateMmcif(VALID_MMCIF).length, 0);

  const symbols = getMmcifDocumentSymbols(VALID_MMCIF);
  assert.equal(symbols.length, 1);
  assert.ok(symbols[0]?.children?.some((c) => c.name === "data_1DEMO"));
  assert.ok(symbols[0]?.children?.some((c) => c.name === "entity 1"));
  assert.ok(symbols[0]?.children?.some((c) => c.name === "ALA"));

  const hoverBlock = getMmcifHover(VALID_MMCIF, { line: 0, character: 2 });
  assert.ok(hoverBlock);
  assert.ok(hoverBlock.contents.value.includes("data_1DEMO"));

  const lines = VALID_MMCIF.split("\n");
  const atomLine = lines.findIndex((l) => l.startsWith("ATOM 2"));
  assert.ok(atomLine >= 0);
  const hoverAtom = getMmcifHover(VALID_MMCIF, { line: atomLine, character: 2 });
  assert.ok(hoverAtom);
  assert.ok(hoverAtom.contents.value.includes("CA"));

  const actionRes = (await executeMmcifAction("mmcif_to_dae", VALID_MMCIF)) as {
    variableCount: number;
    equationCount: number;
  };
  assert.equal(actionRes.variableCount, actionRes.equationCount);
});
