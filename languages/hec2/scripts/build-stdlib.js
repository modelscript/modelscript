// SPDX-License-Identifier: AGPL-3.0-or-later

import { runCleanroomStdLibBuild } from "../../../scripts/build/build-cleanroom-stdlib.js";
import { buildHec2CleanroomSchemas } from "../src/catalog/hec2-std-schemas.ts";

await runCleanroomStdLibBuild({
  langName: "hec2",
  importMetaUrl: import.meta.url,
  buildSchemas: buildHec2CleanroomSchemas,
  description: (count) =>
    `Cleanroom USACE HEC-2 / Chow Manning roughness & bridge/culvert loss standard library (${count} schemas, cleanroom SVG icons, AssemblyScript WASM runtime)`,
});
