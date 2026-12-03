// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { extractModelicaDroppableClass, uint8ArrayToBase64 } from "../src/workbench/util/file-drop-utils.js";

describe("file-drop-utils", () => {
  it("extracts model and block class names with optional within package prefix", () => {
    assert.deepEqual(
      extractModelicaDroppableClass(`
        model SimpleCircuit
          Real x;
        end SimpleCircuit;
      `),
      { className: "SimpleCircuit", kind: "model" },
    );

    assert.deepEqual(
      extractModelicaDroppableClass(`
        within MyLib.Controllers;
        partial block PidController "Controller"
          input Real u;
        end PidController;
      `),
      { className: "MyLib.Controllers.PidController", kind: "block" },
    );
  });

  it("ignores comments, string literals, and non-component declarations", () => {
    assert.deepEqual(
      extractModelicaDroppableClass(`
        // model CommentedOut should be ignored
        /* block AlsoCommented */
        connector Pin "model InsideString"
          Real v;
        end Pin;
        model ActualResistor
          Pin p;
        end ActualResistor;
      `),
      { className: "ActualResistor", kind: "model" },
    );

    assert.equal(
      extractModelicaDroppableClass(`
        package Helpers
          function add
            input Real a;
          end add;
        end Helpers;
      `),
      null,
    );
  });

  it("encodes multi-chunk Uint8Array payloads to base64 accurately", () => {
    const sample = new Uint8Array(70000);
    for (let i = 0; i < sample.length; i++) {
      sample[i] = (i * 31) & 0xff;
    }
    const b64 = uint8ArrayToBase64(sample);
    const decoded = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
    assert.deepEqual(decoded, sample);
  });
});
