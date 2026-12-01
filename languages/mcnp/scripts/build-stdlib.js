// SPDX-License-Identifier: AGPL-3.0-or-later

import { runCleanroomStdLibBuild } from "../../../scripts/build/build-cleanroom-stdlib.js";
import { buildMcnpCleanroomSchemas } from "../src/catalog/mcnp-std-schemas.ts";

await runCleanroomStdLibBuild({
  langName: "mcnp",
  importMetaUrl: import.meta.url,
  buildSchemas: buildMcnpCleanroomSchemas,
  description: (count) =>
    `Cleanroom MCNP ENDF-like isotopic cross-sections, surface & tally archetypes (${count} schemas, cleanroom SVG block icons, AssemblyScript WASM runtime)`,
});
