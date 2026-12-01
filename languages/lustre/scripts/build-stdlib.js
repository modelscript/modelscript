// SPDX-License-Identifier: AGPL-3.0-or-later

import { runCleanroomStdLibBuild } from "../../../scripts/build/build-cleanroom-stdlib.js";
import { buildLustreCleanroomSchemas } from "../src/catalog/lustre-std-schemas.ts";

await runCleanroomStdLibBuild({
  langName: "lustre",
  importMetaUrl: import.meta.url,
  buildSchemas: buildLustreCleanroomSchemas,
  description: (count) =>
    `Cleanroom Lustre/SCADE synchronous temporal operator standard library (${count} operators, cleanroom SVG block icons, AssemblyScript WASM runtime)`,
});
