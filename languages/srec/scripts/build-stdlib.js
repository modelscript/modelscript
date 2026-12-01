// SPDX-License-Identifier: AGPL-3.0-or-later

import { runCleanroomStdLibBuild } from "../../../scripts/build/build-cleanroom-stdlib.js";
import { buildSrecCleanroomSchemas } from "../src/catalog/srec-std-schemas.ts";

await runCleanroomStdLibBuild({
  langName: "srec",
  importMetaUrl: import.meta.url,
  buildSchemas: buildSrecCleanroomSchemas,
  description: (count) =>
    `Cleanroom Motorola S-Record (S0–S9) & 6800/68000/ColdFire/PowerPC memory map standard library (${count} schemas, cleanroom SVG block icons, AssemblyScript WASM runtime)`,
});
