// SPDX-License-Identifier: AGPL-3.0-or-later

import { runCleanroomStdLibBuild } from "../../../scripts/build/build-cleanroom-stdlib.js";
import { buildSindaCleanroomSchemas } from "../src/catalog/sinda-std-schemas.ts";

await runCleanroomStdLibBuild({
  langName: "sinda",
  importMetaUrl: import.meta.url,
  buildSchemas: buildSindaCleanroomSchemas,
  description: (count) =>
    `Cleanroom NASA SINDA thermal solver routines & spacecraft thermal material catalog (${count} schemas, cleanroom SVG icons, AssemblyScript WASM runtime)`,
});
