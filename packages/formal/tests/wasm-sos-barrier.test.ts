// SPDX-License-Identifier: AGPL-3.0-or-later

import { getDefaultWasmExports } from "@modelscript/runtime";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { certifyPsdInterval } from "../src/analysis/wasm_sos_barrier.js";

describe("WASM SOS Barrier Certificate Kernels", () => {
  it("executes certifyPsdInterval in WASM linear memory", () => {
    const w = getDefaultWasmExports();
    assert.equal(typeof w?.sos_certifyPsdInterval, "function", "sos_certifyPsdInterval should be exported");

    const pd = certifyPsdInterval(
      [
        [4.0, 1.0],
        [1.0, 3.0],
      ],
      0.5,
    );
    assert.equal(pd.certified, true);
    assert.ok(pd.minPivotLo > 0);

    const notPd = certifyPsdInterval(
      [
        [1.0, 2.0],
        [2.0, 1.0],
      ],
      0.0,
    );
    assert.equal(notPd.certified, false);
  });
});
