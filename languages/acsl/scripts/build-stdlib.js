// SPDX-License-Identifier: AGPL-3.0-or-later

import { runCleanroomStdLibBuild } from "../../../scripts/build/build-cleanroom-stdlib.js";
import { buildAcslCleanroomSchemas } from "../src/catalog/acsl-std-schemas.ts";

await runCleanroomStdLibBuild({
  langName: "acsl",
  importMetaUrl: import.meta.url,
  buildSchemas: buildAcslCleanroomSchemas,
  description: (count) =>
    `Cleanroom ACSL (Advanced Continuous Simulation Language, 1975) standard operator library (${count} schemas, cleanroom SVG block icons, AssemblyScript WASM runtime)`,
});
