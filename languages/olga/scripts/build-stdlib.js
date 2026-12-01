// SPDX-License-Identifier: AGPL-3.0-or-later

import { runCleanroomStdLibBuild } from "../../../scripts/build/build-cleanroom-stdlib.js";
import { buildOlgaCleanroomSchemas } from "../src/catalog/olga-std-schemas.ts";

await runCleanroomStdLibBuild({
  langName: "olga",
  importMetaUrl: import.meta.url,
  buildSchemas: buildOlgaCleanroomSchemas,
  description: (count) =>
    `Cleanroom SLB OLGA standard multiphase pipeline equipment & correlation library (${count} schemas, cleanroom SVG block icons, AssemblyScript WASM runtime)`,
});
