// SPDX-License-Identifier: AGPL-3.0-or-later

import { runCleanroomStdLibBuild } from "../../../scripts/build/build-cleanroom-stdlib.js";
import { buildEasy5CleanroomSchemas } from "../src/catalog/easy5-std-schemas.ts";

await runCleanroomStdLibBuild({
  langName: "easy5",
  importMetaUrl: import.meta.url,
  buildSchemas: buildEasy5CleanroomSchemas,
  description: (count) =>
    `Cleanroom Easy5 standard component library across GP, HC, GD, EC, AE, and VC domains (${count} schemas, cleanroom SVG block icons, AssemblyScript WASM runtime)`,
});
