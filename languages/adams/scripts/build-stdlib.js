// SPDX-License-Identifier: AGPL-3.0-or-later

import { runCleanroomStdLibBuild } from "../../../scripts/build/build-cleanroom-stdlib.js";
import { buildAdamsCleanroomSchemas } from "../src/catalog/adams-std-schemas.ts";

await runCleanroomStdLibBuild({
  langName: "adams",
  importMetaUrl: import.meta.url,
  buildSchemas: buildAdamsCleanroomSchemas,
  description: (count) =>
    `Cleanroom MSC Adams / Solver standard multibody library (${count} schemas, cleanroom SVG block icons, AssemblyScript WASM runtime)`,
});
