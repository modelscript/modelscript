// SPDX-License-Identifier: AGPL-3.0-or-later

import { runCleanroomStdLibBuild } from "../../../scripts/build/build-cleanroom-stdlib.js";
import { buildMelcorCleanroomSchemas } from "../src/catalog/melcor-std-schemas.ts";

await runCleanroomStdLibBuild({
  langName: "melcor",
  importMetaUrl: import.meta.url,
  buildSchemas: buildMelcorCleanroomSchemas,
  description: (count) =>
    `Cleanroom Sandia MELCOR severe-accident standard library (${count} schemas, cleanroom SVG block icons, AssemblyScript WASM runtime)`,
});
