// SPDX-License-Identifier: AGPL-3.0-or-later

import { runCleanroomStdLibBuild } from "../../../scripts/build/build-cleanroom-stdlib.js";
import { buildVhdlCleanroomSchemas } from "../src/catalog/vhdl-std-schemas.ts";

await runCleanroomStdLibBuild({
  langName: "vhdl",
  importMetaUrl: import.meta.url,
  buildSchemas: buildVhdlCleanroomSchemas,
  description: (count) =>
    `Cleanroom IEEE 1076 / 1164 / NUMERIC_STD VHDL standard library (${count} schemas, cleanroom SVG block icons, AssemblyScript WASM runtime)`,
});
