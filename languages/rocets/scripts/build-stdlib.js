// SPDX-License-Identifier: AGPL-3.0-or-later

import { runCleanroomStdLibBuild } from "../../../scripts/build/build-cleanroom-stdlib.js";
import { buildRocetsCleanroomSchemas } from "../src/catalog/rocets-std-schemas.ts";

await runCleanroomStdLibBuild({
  langName: "rocets",
  importMetaUrl: import.meta.url,
  buildSchemas: buildRocetsCleanroomSchemas,
  description: (count) =>
    `Cleanroom NASA ROCETS / Sutton / Huzel-Huang rocket propulsion standard library (${count} schemas, cleanroom SVG block icons, AssemblyScript WASM runtime)`,
});
