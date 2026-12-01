// SPDX-License-Identifier: AGPL-3.0-or-later

import { runCleanroomStdLibBuild } from "../../../scripts/build/build-cleanroom-stdlib.js";
import { buildEdifCleanroomSchemas } from "../src/catalog/edif-std-schemas.ts";

await runCleanroomStdLibBuild({
  langName: "edif",
  importMetaUrl: import.meta.url,
  buildSchemas: buildEdifCleanroomSchemas,
  description: (count) =>
    `Cleanroom EDIF 2.0.0 GENERIC standard library (${count} cells, cleanroom SVG block icons, AssemblyScript WASM runtime)`,
});
