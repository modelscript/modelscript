// SPDX-License-Identifier: AGPL-3.0-or-later

import { runCleanroomStdLibBuild } from "../../../scripts/build/build-cleanroom-stdlib.js";
import { buildNmtranCleanroomSchemas } from "../src/catalog/nmtran-std-schemas.ts";

await runCleanroomStdLibBuild({
  langName: "nmtran",
  importMetaUrl: import.meta.url,
  buildSchemas: buildNmtranCleanroomSchemas,
  description: (count) =>
    `Cleanroom NONMEM / PREDPP standard pharmacometric library (${count} schemas, cleanroom SVG block icons, AssemblyScript WASM runtime)`,
});
