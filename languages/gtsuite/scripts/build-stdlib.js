// SPDX-License-Identifier: AGPL-3.0-or-later

import { runCleanroomStdLibBuild } from "../../../scripts/build/build-cleanroom-stdlib.js";
import { buildGtSuiteCleanroomSchemas } from "../src/catalog/gtsuite-std-schemas.ts";

await runCleanroomStdLibBuild({
  langName: "gtsuite",
  importMetaUrl: import.meta.url,
  buildSchemas: buildGtSuiteCleanroomSchemas,
  wasmGetterName: "getGtSuiteStdLibWasmBytes",
  description: (count) =>
    `Cleanroom GT-SUITE / GT-POWER standard library (${count} templates, cleanroom SVG block icons, AssemblyScript WASM runtime)`,
});
