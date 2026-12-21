// SPDX-License-Identifier: AGPL-3.0-or-later
// Process environment (`@modelscript/std/sys/env`).
import { HashMap } from "@modelscript/std/coll/hash-map";
import { alloc, scratchAlloc, scratchMark, scratchReset } from "@modelscript/std/mem/arena";
import { copyBytes } from "@modelscript/std/mem/bytes";
import { copyEnvironmentEntry, countEnvironmentEntries } from "@modelscript/std/sys/pal/env";
import { String } from "@modelscript/std/text/string";

const ENTRY_CAPACITY: usize = 32768;

let gEnvOverrides: HashMap<String, String>? = null;
let gEnvUnset: HashMap<String, i32>? = null;

function copyStringToArena(s: String): String {
  let len = s.len as usize;
  let copy = alloc(len + 1);
  if (len > 0) copyBytes(copy, s.data as usize, len);
  unsafe {
    (copy as u8*)[len] = 0u8;
  }
  return String.new(copy, s.len);
}

// Sets an in-process environment variable override checked by `getEnvironment` / `envVars`.
export function setEnv(key: String, value: String): void {
  let keyCopy = copyStringToArena(key);
  let valCopy = copyStringToArena(value);
  let unset = gEnvUnset;
  if (unset != null) unset.remove(keyCopy);
  let overrides = gEnvOverrides;
  if (overrides == null) {
    let created = new HashMap<String, String>(8);
    created.put(keyCopy, valCopy);
    gEnvOverrides = created;
    return;
  }
  overrides.put(keyCopy, valCopy);
}

// Removes an environment variable in the in-process overlay checked by `getEnvironment` / `envVars`.
export function unsetEnv(key: String): void {
  let keyCopy = copyStringToArena(key);
  let overrides = gEnvOverrides;
  if (overrides != null) overrides.remove(keyCopy);
  let unset = gEnvUnset;
  if (unset == null) {
    let created = new HashMap<String, i32>(8);
    created.put(keyCopy, 1);
    gEnvUnset = created;
    return;
  }
  unset.put(keyCopy, 1);
}

export function environmentCount(): i32 {
  if (gEnvOverrides == null && gEnvUnset == null) {
    return countEnvironmentEntries();
  }
  return envVars().len as i32;
}

// Value of variable `name`, copied into the arena (`null` when unset). Entries over 32 KiB are skipped.
@alloc(ManualScratch)
export function getEnvironment(name: String): String? {
  let overrides = gEnvOverrides;
  if (overrides != null) {
    let ov = overrides.get(name);
    if (ov != null) return ov;
  }
  let unset = gEnvUnset;
  if (unset != null && unset.contains(name)) {
    return null;
  }
  let mark = scratchMark();
  let entry = scratchAlloc(ENTRY_CAPACITY);
  let count = countEnvironmentEntries();
  for (let i = 0; i < count; i += 1) {
    let n = copyEnvironmentEntry(i, entry, ENTRY_CAPACITY);
    if (n <= name.len) continue;
    let text = String.new(entry, n as isize);
    let eqByte: u8 = 0u8;
    unsafe {
      eqByte = text.data[name.len];
    }
    if (eqByte != 61u8) continue;
    if (!text.startsWith(name)) continue;
    let valueLen = n - (name.len as i32) - 1;
    let copy = alloc((valueLen + 1) as usize);
    copyBytes(copy, entry + (name.len as usize) + 1, valueLen as usize);
    scratchReset(mark);
    return String.new(copy, valueLen as isize);
  }
  scratchReset(mark);
  return null;
}

// Returns all process environment variables as a `HashMap<String, String>` copied into the arena.
@alloc(ManualScratch)
export function envVars(): HashMap<String, String> {
  let count = countEnvironmentEntries();
  let map = new HashMap<String, String>(count if count > 8 else 8);
  if (count > 0) {
    let mark = scratchMark();
    let entry = scratchAlloc(ENTRY_CAPACITY);
    for (let i = 0; i < count; i += 1) {
      let n = copyEnvironmentEntry(i, entry, ENTRY_CAPACITY);
      if (n <= 0) continue;
      let eqIdx = -1;
      unsafe {
        let data = entry as u8*;
        for (let j = 0; j < n; j += 1) {
          if (data[j] == 61u8) {
            eqIdx = j;
            break;
          }
        }
      }
      if (eqIdx <= 0) continue;
      let keyLen = eqIdx as usize;
      let valLen = (n - eqIdx - 1) as usize;
      let keyCopy = alloc(keyLen + 1);
      copyBytes(keyCopy, entry, keyLen);
      let valCopy = alloc(valLen + 1);
      if (valLen > 0) copyBytes(valCopy, entry + keyLen + 1, valLen);
      unsafe {
        (keyCopy as u8*)[keyLen] = 0u8;
        (valCopy as u8*)[valLen] = 0u8;
      }
      map.put(String.new(keyCopy, keyLen as isize), String.new(valCopy, valLen as isize));
    }
    scratchReset(mark);
  }
  let unset = gEnvUnset;
  if (unset != null) {
    let n = unset.slotCount();
    for (let i: isize = 0; i < n; i += 1) {
      if (unset.slotUsed(i)) map.remove(unset.slotKey(i));
    }
  }
  let overrides = gEnvOverrides;
  if (overrides != null) {
    let n = overrides.slotCount();
    for (let i: isize = 0; i < n; i += 1) {
      if (overrides.slotUsed(i)) map.put(overrides.slotKey(i), overrides.slotValue(i));
    }
  }
  return map;
}
