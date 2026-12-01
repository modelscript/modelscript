// SPDX-License-Identifier: AGPL-3.0-or-later

import { runCleanroomStdLibBuild } from "../../../scripts/build/build-cleanroom-stdlib.js";
import { buildToughCleanroomSchemas } from "../src/catalog/tough-std-schemas.ts";

await runCleanroomStdLibBuild({
  langName: "tough",
  importMetaUrl: import.meta.url,
  buildSchemas: buildToughCleanroomSchemas,
  description: (count) =>
    `Cleanroom LBNL TOUGH2 / TOUGH3 EOS & porous-media constitutive standard library (${count} schemas, cleanroom SVG block icons, AssemblyScript WASM runtime)`,
});
