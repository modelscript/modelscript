// SPDX-License-Identifier: AGPL-3.0-or-later

import { runCleanroomStdLibBuild } from "../../../scripts/build/build-cleanroom-stdlib.js";
import { buildHec1CleanroomSchemas } from "../src/catalog/hec1-std-schemas.ts";

await runCleanroomStdLibBuild({
  langName: "hec1",
  importMetaUrl: import.meta.url,
  buildSchemas: buildHec1CleanroomSchemas,
  description: (count) =>
    `Cleanroom USACE HEC-1 / USDA TR-55 hydrologic standard library (${count} schemas, cleanroom SVG block icons, AssemblyScript WASM runtime)`,
});
