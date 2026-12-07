// SPDX-License-Identifier: AGPL-3.0-or-later

import { language } from "@modelscript/dsl";
import { zenerGrammar } from "./grammar/zener-grammar.js";
import { canIndexZenerFile, indexZenerFile } from "./indexing.js";

export const zenerLanguage = language({
  name: "zener",
  fileExtensions: [".zen"],
  maturity: "experimental",
  indexing: {
    indexFile: indexZenerFile,
    canIndex: canIndexZenerFile,
  },
  lsp: {
    fileExtensions: [".zen"],
    folding: ["DefStmt", "ForStmt", "IfStmt"],
    outline: ["LoadStmt", "DefStmt", "AssignStmt"],
  },
  word: zenerGrammar.word,
  extras: zenerGrammar.extras,
  conflicts: zenerGrammar.conflicts,
  rules: zenerGrammar.rules,
  ui: {
    stencils: [
      { label: "Resistor", snippet: 'Resistor(name="R1", value="10k", package="0603", P1=vcc, P2=gnd)\n' },
      { label: "Capacitor", snippet: 'Capacitor(name="C1", value="100nF", package="0603", P1=vcc, P2=gnd)\n' },
      { label: "Design Check", snippet: 'check(len(vcc) > 0, "VCC rail present")\n' },
    ],
  },
});
