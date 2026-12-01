// SPDX-License-Identifier: AGPL-3.0-or-later

import { runCleanroomStdLibBuild } from "../../../scripts/build/build-cleanroom-stdlib.js";
import { buildTrasysCleanroomSchemas } from "../src/catalog/trasys-std-schemas.ts";

await runCleanroomStdLibBuild({
  langName: "trasys",
  importMetaUrl: import.meta.url,
  buildSchemas: buildTrasysCleanroomSchemas,
  description: (count) =>
    `Cleanroom NASA TRASYS thermal radiation & spacecraft coating standard library (${count} schemas, cleanroom SVG block icons, AssemblyScript WASM runtime)`,
});
