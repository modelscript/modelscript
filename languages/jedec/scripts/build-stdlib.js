// SPDX-License-Identifier: AGPL-3.0-or-later

import { runCleanroomStdLibBuild } from "../../../scripts/build/build-cleanroom-stdlib.js";
import { buildJedecCleanroomSchemas } from "../src/catalog/jedec-std-schemas.ts";

await runCleanroomStdLibBuild({
  langName: "jedec",
  importMetaUrl: import.meta.url,
  buildSchemas: buildJedecCleanroomSchemas,
  description: (count) =>
    `Cleanroom JEDEC JESD3 classic 1980s PLD & field descriptor standard library (${count} schemas, cleanroom SVG icons, AssemblyScript WASM runtime)`,
});
