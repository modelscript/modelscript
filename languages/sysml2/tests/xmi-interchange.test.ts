// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { SysML2XmiInterchange } from "../src/xmi-interchange.js";

describe("OMG SysML v2 / KerML XMI 2.5.1 Interchange", () => {
  it("exports SysML v2 source to XMI 2.5.1 and round-trips back to valid SysML v2 text", async () => {
    const src = `
      package FlightControl {
        part def Sensor;
        abstract part def Actuator;
        part def Rudder :> Actuator {
          attribute gain : Real = 1.5;
          part imu : Sensor;
        }
      }
    `;

    const xmi = await SysML2XmiInterchange.exportToXmi(src);
    assert.ok(xmi.includes("<xmi:XMI"));
    assert.ok(xmi.includes('xmi:type="sysml:Package"'));
    assert.ok(xmi.includes('declaredName="FlightControl"'));
    assert.ok(xmi.includes('xmi:type="kerml:Subclassification"'));
    assert.ok(xmi.includes('general="Actuator"'));

    const reconstructed = SysML2XmiInterchange.importFromXmi(xmi);
    assert.ok(reconstructed.includes("package FlightControl"));
    assert.ok(reconstructed.includes("part def Sensor;"));
    assert.ok(reconstructed.includes("abstract part def Actuator;"));
    assert.ok(reconstructed.includes("part def Rudder :> Actuator"));
    assert.ok(reconstructed.includes("attribute gain : Real = 1.5;"));
    assert.ok(reconstructed.includes("part imu : Sensor;"));
  });

  it("round-trips behavioral transitions and requirement constraints through XMI 2.5.1", async () => {
    const src = `
      package GuidanceModes {
        requirement def SafeBoot {
          require constraint { temp < 85 }
        }
        state def BootFSM {
          state init;
          state active;
          transition bootTrans first init accept powerOn if temp < 85 do selfTest then active;
        }
      }
    `;

    const xmi = await SysML2XmiInterchange.exportToXmi(src);
    assert.ok(xmi.includes('constraintKind="require"'));
    assert.ok(xmi.includes('trigger="powerOn"'));
    assert.ok(xmi.includes('guard="temp &lt; 85"'));
    assert.ok(xmi.includes('effect="selfTest"'));

    const reconstructed = SysML2XmiInterchange.importFromXmi(xmi);
    assert.ok(reconstructed.includes("require constraint { temp < 85 }"));
    assert.ok(reconstructed.includes("transition first init accept powerOn if temp < 85 do selfTest then active;"));
  });
});
