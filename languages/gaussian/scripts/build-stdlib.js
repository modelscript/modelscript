// SPDX-License-Identifier: AGPL-3.0-or-later

import { runCleanroomStdLibBuild } from "../../../scripts/build/build-cleanroom-stdlib.js";
import { buildGaussianCleanroomSchemas } from "../src/catalog/gaussian-std-schemas.ts";

await runCleanroomStdLibBuild({
  langName: "gaussian",
  importMetaUrl: import.meta.url,
  buildSchemas: buildGaussianCleanroomSchemas,
  description: (count) =>
    `Cleanroom Gaussian quantum chemistry methods & basis sets standard library (${count} schemas, cleanroom SVG block icons, AssemblyScript WASM runtime)`,
});
