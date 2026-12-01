// SPDX-License-Identifier: AGPL-3.0-or-later

import { runCleanroomStdLibBuild } from "../../../scripts/build/build-cleanroom-stdlib.js";
import { buildSimpackCleanroomSchemas } from "../src/catalog/simpack-std-schemas.ts";

await runCleanroomStdLibBuild({
  langName: "simpack",
  importMetaUrl: import.meta.url,
  buildSchemas: buildSimpackCleanroomSchemas,
  description: (count) =>
    `Cleanroom SIMPACK multibody dynamics standard library (${count} schemas, cleanroom SVG block icons, AssemblyScript WASM runtime)`,
});
