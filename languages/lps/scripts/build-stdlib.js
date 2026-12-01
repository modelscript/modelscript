// SPDX-License-Identifier: AGPL-3.0-or-later

import { runCleanroomStdLibBuild } from "../../../scripts/build/build-cleanroom-stdlib.js";
import { buildLpsCleanroomSchemas } from "../src/catalog/lps-std-schemas.ts";

await runCleanroomStdLibBuild({
  langName: "lps",
  importMetaUrl: import.meta.url,
  buildSchemas: buildLpsCleanroomSchemas,
  description: (count) =>
    `Cleanroom PipelineStudio / Synergi / TGNET standard hydraulic & EOS model library (${count} schemas, cleanroom SVG block icons, AssemblyScript WASM runtime)`,
});
