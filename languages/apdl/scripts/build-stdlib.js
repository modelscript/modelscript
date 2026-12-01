// SPDX-License-Identifier: AGPL-3.0-or-later

import { runCleanroomStdLibBuild } from "../../../scripts/build/build-cleanroom-stdlib.js";
import { buildApdlCleanroomSchemas } from "../src/catalog/apdl-std-schemas.ts";

await runCleanroomStdLibBuild({
  langName: "apdl",
  importMetaUrl: import.meta.url,
  buildSchemas: buildApdlCleanroomSchemas,
  description: (count) =>
    `Cleanroom ANSYS APDL standard element library (${count} element types, cleanroom SVG icons, AssemblyScript WASM runtime)`,
});
