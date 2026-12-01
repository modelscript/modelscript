// SPDX-License-Identifier: AGPL-3.0-or-later

import { runCleanroomStdLibBuild } from "../../../scripts/build/build-cleanroom-stdlib.js";
import { buildCsmpCleanroomSchemas } from "../src/catalog/csmp-std-schemas.ts";

await runCleanroomStdLibBuild({
  langName: "csmp",
  importMetaUrl: import.meta.url,
  buildSchemas: buildCsmpCleanroomSchemas,
  description: (count) =>
    `Cleanroom IBM System/360 CSMP & CSSL-67 standard block library (${count} schemas, cleanroom SVG block icons, AssemblyScript WASM runtime)`,
});
