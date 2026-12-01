// SPDX-License-Identifier: AGPL-3.0-or-later

import { runCleanroomStdLibBuild } from "../../../scripts/build/build-cleanroom-stdlib.js";
import { buildArinc429CleanroomSchemas } from "../src/catalog/arinc429-std-schemas.ts";

await runCleanroomStdLibBuild({
  langName: "arinc429",
  importMetaUrl: import.meta.url,
  buildSchemas: buildArinc429CleanroomSchemas,
  description: (count) =>
    `Cleanroom ARINC 429 commercial avionics equipment label standard library (${count} schemas: ADC 203/205/206/211, IRS 310/311/314/324/325, Radio Altimeter 164)`,
});
