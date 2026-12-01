// SPDX-License-Identifier: AGPL-3.0-or-later

import { runCleanroomStdLibBuild } from "../../../scripts/build/build-cleanroom-stdlib.js";
import { buildRinexCleanroomSchemas } from "../src/catalog/rinex-std-schemas.ts";

await runCleanroomStdLibBuild({
  langName: "rinex",
  importMetaUrl: import.meta.url,
  buildSchemas: buildRinexCleanroomSchemas,
  description: (count) =>
    `Cleanroom RINEX v2 GNSS observation types & WGS-84 / ICD-GPS-200 constants standard library (${count} schemas, cleanroom SVG block icons, AssemblyScript WASM runtime)`,
});
