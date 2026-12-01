// SPDX-License-Identifier: AGPL-3.0-or-later

import { runCleanroomStdLibBuild } from "../../../scripts/build/build-cleanroom-stdlib.js";
import { buildAmplCleanroomSchemas } from "../src/catalog/ampl-std-schemas.ts";

await runCleanroomStdLibBuild({
  langName: "ampl",
  importMetaUrl: import.meta.url,
  buildSchemas: buildAmplCleanroomSchemas,
  description: (count) =>
    `Cleanroom AMPL standard math, probability, piecewise-linear, and aggregation library (${count} schemas, cleanroom SVG block icons, AssemblyScript WASM runtime)`,
});
