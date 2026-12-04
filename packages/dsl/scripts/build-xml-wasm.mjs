// SPDX-License-Identifier: AGPL-3.0-or-later
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildParser } from "../dist/index.js";
import { xmlGrammar } from "../dist/xml/language.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pkgDir = path.resolve(__dirname, "..");
const xmlDir = path.join(pkgDir, "src", "xml");
const srcGenDir = path.join(xmlDir, "src-gen");

fs.mkdirSync(srcGenDir, { recursive: true });

const result = buildParser(xmlGrammar, {
  sourcePath: path.join(xmlDir, "language.ts"),
  emitTablesBlob: true,
  tablesOnly: true,
});
if (!result.tablesBlob) {
  throw new Error("buildParser did not emit tablesBlob for xmlGrammar");
}

fs.writeFileSync(path.join(srcGenDir, "bindings.js"), result.javascriptWrapper.js);
fs.writeFileSync(path.join(srcGenDir, "bindings.d.ts"), result.javascriptWrapper.dts);

const outTables = path.join(xmlDir, "parser.tables.bin");
fs.writeFileSync(outTables, result.tablesBlob);
const staleWasm = path.join(xmlDir, "parser.wasm");
if (fs.existsSync(staleWasm)) fs.rmSync(staleWasm, { force: true });

console.log(`Built ${outTables} (${(result.tablesBlob.length / 1024).toFixed(1)} KB)`);
