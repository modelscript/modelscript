// SPDX-License-Identifier: AGPL-3.0-or-later

import { runCleanroomStdLibBuild } from "../../../scripts/build/build-cleanroom-stdlib.js";
import { buildCymeCleanroomSchemas } from "../src/catalog/cyme-std-schemas.ts";

await runCleanroomStdLibBuild({
  langName: "cyme",
  importMetaUrl: import.meta.url,
  buildSchemas: buildCymeCleanroomSchemas,
  description: (count) =>
    `Cleanroom Eaton CYME distribution equipment standard library (${count} schemas, cleanroom SVG block icons, AssemblyScript WASM runtime)`,
});
