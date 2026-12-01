// SPDX-License-Identifier: AGPL-3.0-or-later

import { runCleanroomStdLibBuild } from "../../../scripts/build/build-cleanroom-stdlib.js";
import { buildLsDynaCleanroomSchemas } from "../src/catalog/lsdyna-std-schemas.ts";

await runCleanroomStdLibBuild({
  langName: "lsdyna",
  importMetaUrl: import.meta.url,
  buildSchemas: buildLsDynaCleanroomSchemas,
  wasmGetterName: "getLsDynaStdLibWasmBytes",
  description: (count) =>
    `Cleanroom LS-DYNA / DYNA3D explicit dynamics material & section standard library (${count} schemas, cleanroom SVG icons, AssemblyScript WASM runtime)`,
});
