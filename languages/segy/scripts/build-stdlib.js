// SPDX-License-Identifier: AGPL-3.0-or-later

import { runCleanroomStdLibBuild } from "../../../scripts/build/build-cleanroom-stdlib.js";
import { buildSegyCleanroomSchemas } from "../src/catalog/segy-std-schemas.ts";

await runCleanroomStdLibBuild({
  langName: "segy",
  importMetaUrl: import.meta.url,
  buildSchemas: buildSegyCleanroomSchemas,
  description: (count) =>
    `Cleanroom SEG-Y Rev 0 / Rev 1 header schemas and standard seismic wavelets (${count} schemas, cleanroom SVG block icons, AssemblyScript WASM runtime)`,
});
