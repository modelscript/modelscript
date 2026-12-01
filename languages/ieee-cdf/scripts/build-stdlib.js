// SPDX-License-Identifier: AGPL-3.0-or-later

import { runCleanroomStdLibBuild } from "../../../scripts/build/build-cleanroom-stdlib.js";
import { buildIeeeCdfCleanroomSchemas } from "../src/catalog/ieee-cdf-std-schemas.ts";

await runCleanroomStdLibBuild({
  langName: "ieee-cdf",
  importMetaUrl: import.meta.url,
  buildSchemas: buildIeeeCdfCleanroomSchemas,
  description: (count) =>
    `Cleanroom IEEE Common Data Format (1973) & BPA IPF power-flow standard library (${count} schemas, cleanroom SVG block icons, AssemblyScript WASM runtime)`,
});
