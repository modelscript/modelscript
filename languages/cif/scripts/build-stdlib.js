// SPDX-License-Identifier: AGPL-3.0-or-later

import { runCleanroomStdLibBuild } from "../../../scripts/build/build-cleanroom-stdlib.js";
import { buildCifCleanroomSchemas } from "../src/catalog/cif-std-schemas.ts";

await runCleanroomStdLibBuild({
  langName: "cif",
  importMetaUrl: import.meta.url,
  buildSchemas: buildCifCleanroomSchemas,
  description: (count) =>
    `Cleanroom MOSIS SCMOS & Mead-Conway CIF 2.0 IC layout standard library (${count} schemas, SVG layer icons, AssemblyScript WASM runtime)`,
});
