// SPDX-License-Identifier: AGPL-3.0-or-later

import { runCleanroomStdLibBuild } from "../../../scripts/build/build-cleanroom-stdlib.js";
import { buildEndf6CleanroomSchemas } from "../src/catalog/endf6-std-schemas.ts";

await runCleanroomStdLibBuild({
  langName: "endf6",
  importMetaUrl: import.meta.url,
  buildSchemas: buildEndf6CleanroomSchemas,
  description: (count) =>
    `Cleanroom ENDF-6 MF/MT reaction schemas and reference nuclides (${count} schemas, cleanroom SVG block icons, AssemblyScript WASM runtime)`,
});
