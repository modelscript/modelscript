// SPDX-License-Identifier: AGPL-3.0-or-later

import { runCleanroomStdLibBuild } from "../../../scripts/build/build-cleanroom-stdlib.js";
import { buildDoe2CleanroomSchemas } from "../src/catalog/doe2-std-schemas.ts";

await runCleanroomStdLibBuild({
  langName: "doe2",
  importMetaUrl: import.meta.url,
  buildSchemas: buildDoe2CleanroomSchemas,
  description: (count) =>
    `Cleanroom ASHRAE / LBNL DOE-2 building materials, glazing, and HVAC systems standard library (${count} schemas, SVG block icons, AssemblyScript WASM runtime)`,
});
