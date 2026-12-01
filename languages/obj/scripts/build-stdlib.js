// SPDX-License-Identifier: AGPL-3.0-or-later

import { runCleanroomStdLibBuild } from "../../../scripts/build/build-cleanroom-stdlib.js";
import { buildObjCleanroomSchemas } from "../src/catalog/obj-std-schemas.ts";

await runCleanroomStdLibBuild({
  langName: "obj",
  importMetaUrl: import.meta.url,
  buildSchemas: buildObjCleanroomSchemas,
  description: (count) =>
    `Cleanroom Wavefront OBJ geometry primitives & engineering MTL materials standard library (${count} schemas, cleanroom SVG icons, AssemblyScript WASM runtime)`,
});
