// SPDX-License-Identifier: AGPL-3.0-or-later

import { runCleanroomStdLibBuild } from "../../../scripts/build/build-cleanroom-stdlib.js";
import { buildMolfileCleanroomSchemas } from "../src/catalog/molfile-std-schemas.ts";

await runCleanroomStdLibBuild({
  langName: "molfile",
  importMetaUrl: import.meta.url,
  buildSchemas: buildMolfileCleanroomSchemas,
  description: (count) =>
    `Cleanroom MDL Molfile/SDF periodic table and canonical molecule standard library (${count} schemas, AssemblyScript WASM runtime)`,
});
