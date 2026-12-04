// SPDX-License-Identifier: AGPL-3.0-or-later

import { emitAssemblyScriptCodec, emitTypeScriptCodecBindings } from "@modelscript/dsl";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { psseSavSoaCodecDef } from "../src/parser/codec-defs.js";

const psseDir = fileURLToPath(new URL("..", import.meta.url));
fs.mkdirSync(path.join(psseDir, "as-gen"), { recursive: true });
fs.mkdirSync(path.join(psseDir, "src-gen"), { recursive: true });
fs.writeFileSync(
  path.join(psseDir, "as-gen", "psse-sav-codec.ts"),
  emitAssemblyScriptCodec(psseSavSoaCodecDef),
  "utf-8",
);
fs.writeFileSync(
  path.join(psseDir, "src-gen", "psse-sav-codec.ts"),
  emitTypeScriptCodecBindings(psseSavSoaCodecDef),
  "utf-8",
);
