// SPDX-License-Identifier: AGPL-3.0-or-later

import { runCleanroomStdLibBuild } from "../../../scripts/build/build-cleanroom-stdlib.js";
import { buildIhexCleanroomSchemas } from "../src/catalog/ihex-std-schemas.ts";

await runCleanroomStdLibBuild({
  langName: "ihex",
  importMetaUrl: import.meta.url,
  buildSchemas: buildIhexCleanroomSchemas,
  description: (count) =>
    `Cleanroom Intel HEX record types (00–05) and MCU flash layouts standard library (${count} schemas, cleanroom SVG block icons, AssemblyScript WASM runtime)`,
});
