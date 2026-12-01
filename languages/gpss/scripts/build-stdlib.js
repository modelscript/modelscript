// SPDX-License-Identifier: AGPL-3.0-or-later

import { runCleanroomStdLibBuild } from "../../../scripts/build/build-cleanroom-stdlib.js";
import { buildGpssCleanroomSchemas } from "../src/catalog/gpss-std-schemas.ts";

await runCleanroomStdLibBuild({
  langName: "gpss",
  importMetaUrl: import.meta.url,
  buildSchemas: buildGpssCleanroomSchemas,
  description: (count) =>
    `Cleanroom GPSS (General Purpose Simulation System, 1961) discrete-event standard library (${count} schemas, cleanroom SVG block icons, AssemblyScript WASM runtime)`,
});
