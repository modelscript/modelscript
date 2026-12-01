// SPDX-License-Identifier: AGPL-3.0-or-later

import { runCleanroomStdLibBuild } from "../../../scripts/build/build-cleanroom-stdlib.js";
import { buildNec2CleanroomSchemas } from "../src/catalog/nec2-std-schemas.ts";

await runCleanroomStdLibBuild({
  langName: "nec2",
  importMetaUrl: import.meta.url,
  buildSchemas: buildNec2CleanroomSchemas,
  description: (count) =>
    `Cleanroom LLNL NEC-2 wire antenna standard library (${count} archetypes, cleanroom SVG block icons, AssemblyScript WASM runtime)`,
});
