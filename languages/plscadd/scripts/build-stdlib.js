// SPDX-License-Identifier: AGPL-3.0-or-later

import { runCleanroomStdLibBuild } from "../../../scripts/build/build-cleanroom-stdlib.js";
import { buildPlsCaddCleanroomSchemas } from "../src/catalog/plscadd-std-schemas.ts";

await runCleanroomStdLibBuild({
  langName: "plscadd",
  importMetaUrl: import.meta.url,
  buildSchemas: buildPlsCaddCleanroomSchemas,
  wasmGetterName: "getPlsCaddStdLibWasmBytes",
  description: (count) =>
    `Cleanroom Bentley PLS-CADD overhead transmission line standard library (${count} schemas: ASTM/IEC conductors, ASCE structures, insulators, NESC C2 / IEC 60826 load cases, cleanroom SVG icons, AssemblyScript WASM runtime)`,
});
