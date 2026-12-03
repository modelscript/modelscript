// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * IEEE 1815 / DNP3 SCADA Device Profile Parser.
 *
 * Ingests XML Device Profile documents (compliant with IEEE Std 1815-2012 / DNP3 Technical Committee)
 * and JSON SCADA point map configurations via the native `dnp3` WASM GLR parser.
 */

import type { XmlElement } from "@modelscript/dsl/xml";
import type {
  Dnp3AnalogInput,
  Dnp3AnalogOutput,
  Dnp3BinaryInput,
  Dnp3BinaryOutput,
  Dnp3Counter,
  Dnp3DeviceProfile,
  Dnp3EventClass,
} from "../types.js";
import { parseDnp3JsonValue, parseDnp3XmlDocument } from "./wasm-loader.js";

function localName(name: string): string {
  const idx = name.indexOf(":");
  return idx >= 0 ? name.slice(idx + 1) : name;
}

function getAttr(el: XmlElement, ...names: string[]): string | undefined {
  for (const name of names) {
    const exact = el.attributes.find((a) => a.name === name);
    if (exact) return exact.value;
    const local = el.attributes.find((a) => localName(a.name).toLowerCase() === name.toLowerCase());
    if (local) return local.value;
  }
  return undefined;
}

function walkElements(el: XmlElement, visitor: (node: XmlElement, localLower: string) => void): void {
  visitor(el, localName(el.name).toLowerCase());
  for (const child of el.children) {
    walkElements(child, visitor);
  }
}

export function parseDnp3(content: string): Dnp3DeviceProfile {
  const trimmed = content.trim();
  if (trimmed.startsWith("{")) {
    return parseDnp3Json(trimmed);
  }
  return parseDnp3Xml(trimmed);
}

export function parseDnp3Xml(xmlText: string): Dnp3DeviceProfile {
  let id = "DNP3_Device";
  let deviceName = "DNP3 Outstation";
  let vendor = "Generic Utility";
  let version = "1.0";
  let outstationAddress = 10;
  let masterAddress = 1;

  const binaryInputs: Dnp3BinaryInput[] = [];
  const binaryOutputs: Dnp3BinaryOutput[] = [];
  const analogInputs: Dnp3AnalogInput[] = [];
  const analogOutputs: Dnp3AnalogOutput[] = [];
  const counters: Dnp3Counter[] = [];

  const doc = parseDnp3XmlDocument(xmlText);
  if (doc.root) {
    const rootId = getAttr(doc.root, "id");
    if (rootId) id = rootId;

    walkElements(doc.root, (el, tag) => {
      switch (tag) {
        case "devicename":
          if (el.text.trim()) deviceName = el.text.trim();
          break;
        case "vendor":
          if (el.text.trim()) vendor = el.text.trim();
          break;
        case "version":
          if (el.text.trim()) version = el.text.trim();
          break;
        case "outstationaddress": {
          const parsed = parseInt(el.text.trim(), 10);
          if (Number.isFinite(parsed)) outstationAddress = parsed;
          break;
        }
        case "masteraddress": {
          const parsed = parseInt(el.text.trim(), 10);
          if (Number.isFinite(parsed)) masterAddress = parsed;
          break;
        }
        case "binaryinput": {
          const idx = parseInt(getAttr(el, "index", "idx") ?? String(binaryInputs.length), 10);
          const name = getAttr(el, "name", "pointName") ?? `BI_${idx}`;
          const cls = (parseInt(getAttr(el, "class") ?? "1", 10) as Dnp3EventClass) || 1;
          const normalRaw = getAttr(el, "normalState");
          const normal = normalRaw !== undefined ? (parseInt(normalRaw, 10) as 0 | 1) : undefined;
          binaryInputs.push({ index: idx, name, eventClass: cls, normalState: normal });
          break;
        }
        case "binaryoutput": {
          const idx = parseInt(getAttr(el, "index", "idx") ?? String(binaryOutputs.length), 10);
          const name = getAttr(el, "name", "pointName") ?? `BO_${idx}`;
          binaryOutputs.push({ index: idx, name });
          break;
        }
        case "analoginput": {
          const idx = parseInt(getAttr(el, "index", "idx") ?? String(analogInputs.length), 10);
          const name = getAttr(el, "name", "pointName") ?? `AI_${idx}`;
          const cls = (parseInt(getAttr(el, "class") ?? "2", 10) as Dnp3EventClass) || 2;
          const deadband = parseFloat(getAttr(el, "deadband") ?? "0.0") || 0.0;
          const mult = parseFloat(getAttr(el, "mult", "multiplier") ?? "1.0") || 1.0;
          const offset = parseFloat(getAttr(el, "offset") ?? "0.0") || 0.0;
          const units = getAttr(el, "units", "unit") ?? "";
          const minRaw = getAttr(el, "min");
          const maxRaw = getAttr(el, "max");
          const minVal = minRaw !== undefined ? parseFloat(minRaw) : undefined;
          const maxVal = maxRaw !== undefined ? parseFloat(maxRaw) : undefined;
          analogInputs.push({
            index: idx,
            name,
            eventClass: cls,
            deadband,
            scalingMultiplier: mult,
            scalingOffset: offset,
            units,
            minVal,
            maxVal,
          });
          break;
        }
        case "analogoutput": {
          const idx = parseInt(getAttr(el, "index", "idx") ?? String(analogOutputs.length), 10);
          const name = getAttr(el, "name", "pointName") ?? `AO_${idx}`;
          const units = getAttr(el, "units", "unit");
          const minRaw = getAttr(el, "min");
          const maxRaw = getAttr(el, "max");
          const minVal = minRaw !== undefined ? parseFloat(minRaw) : undefined;
          const maxVal = maxRaw !== undefined ? parseFloat(maxRaw) : undefined;
          analogOutputs.push({ index: idx, name, units, minVal, maxVal });
          break;
        }
        case "counter": {
          const idx = parseInt(getAttr(el, "index", "idx") ?? String(counters.length), 10);
          const name = getAttr(el, "name", "pointName") ?? `CTR_${idx}`;
          const cls = (parseInt(getAttr(el, "class") ?? "1", 10) as Dnp3EventClass) || 1;
          const units = getAttr(el, "units", "unit");
          counters.push({ index: idx, name, eventClass: cls, units });
          break;
        }
      }
    });
  }

  return {
    id,
    deviceName,
    vendor,
    version,
    outstationAddress,
    masterAddress,
    binaryInputs,
    binaryOutputs,
    analogInputs,
    analogOutputs,
    counters,
  };
}

export function parseDnp3Json(jsonText: string): Dnp3DeviceProfile {
  const data = parseDnp3JsonValue(jsonText) as Partial<Dnp3DeviceProfile>;
  return {
    id: data.id || "DNP3_JSON_Device",
    deviceName: data.deviceName || "DNP3 Device",
    vendor: data.vendor || "Generic Vendor",
    version: data.version || "1.0",
    outstationAddress: data.outstationAddress ?? 10,
    masterAddress: data.masterAddress ?? 1,
    binaryInputs: data.binaryInputs || [],
    binaryOutputs: data.binaryOutputs || [],
    analogInputs: data.analogInputs || [],
    analogOutputs: data.analogOutputs || [],
    counters: data.counters || [],
  };
}
