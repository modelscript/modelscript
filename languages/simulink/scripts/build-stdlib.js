// SPDX-License-Identifier: AGPL-3.0-or-later

import { runCleanroomStdLibBuild } from "../../../scripts/build/build-cleanroom-stdlib.js";
import { buildSimulinkCleanroomSchemas } from "../src/catalog/simulink-std-schemas.ts";

await runCleanroomStdLibBuild({
  langName: "simulink",
  importMetaUrl: import.meta.url,
  buildSchemas: buildSimulinkCleanroomSchemas,
  description: (count) =>
    `Cleanroom Simulink standard blockset library (${count} blocks, cleanroom SVG icons, AssemblyScript WASM runtime)`,
});
