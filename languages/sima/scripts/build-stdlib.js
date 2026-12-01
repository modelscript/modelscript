// SPDX-License-Identifier: AGPL-3.0-or-later

import { runCleanroomStdLibBuild } from "../../../scripts/build/build-cleanroom-stdlib.js";
import { buildSimaCleanroomSchemas } from "../src/catalog/sima-std-schemas.ts";

await runCleanroomStdLibBuild({
  langName: "sima",
  importMetaUrl: import.meta.url,
  buildSchemas: buildSimaCleanroomSchemas,
  description: (count) =>
    `Cleanroom SINTEF SIMA (SIMO / RIFLEX) offshore & marine standard model library (${count} schemas, cleanroom SVG block icons, AssemblyScript WASM runtime)`,
});
