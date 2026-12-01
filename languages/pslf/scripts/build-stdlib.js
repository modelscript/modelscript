// SPDX-License-Identifier: AGPL-3.0-or-later

import { runCleanroomStdLibBuild } from "../../../scripts/build/build-cleanroom-stdlib.js";
import { buildPslfCleanroomSchemas } from "../src/catalog/pslf-std-schemas.ts";

await runCleanroomStdLibBuild({
  langName: "pslf",
  importMetaUrl: import.meta.url,
  buildSchemas: buildPslfCleanroomSchemas,
  description: (count) =>
    `Cleanroom GE PSLF / WECC standard dynamic model library (${count} schemas, cleanroom SVG block icons, AssemblyScript WASM runtime)`,
});
