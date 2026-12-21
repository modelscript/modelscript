// SPDX-License-Identifier: AGPL-3.0-or-later
// Parsed CLI result container (`@modelscript/std/cli/result`).
import { Vector } from "@modelscript/std/coll/vector";
import { HashMap } from "@modelscript/std/coll/hash-map";
import { String } from "@modelscript/std/text/string";

export class CliResult {
  subcommand: String;
  positionals: Vector<String>;
  private bools: HashMap<String, bool>;
  private ints: HashMap<String, i64>;
  private floats: HashMap<String, f64>;
  private strs: HashMap<String, String>;
  private seen: HashMap<String, bool>;

  constructor() {
    this.subcommand = String.new(0, 0);
    this.positionals = new Vector<String>(8);
    this.bools = new HashMap<String, bool>(16);
    this.ints = new HashMap<String, i64>(16);
    this.floats = new HashMap<String, f64>(16);
    this.strs = new HashMap<String, String>(16);
    this.seen = new HashMap<String, bool>(16);
  }

  getBool(name: String): bool {
    return this.bools.getOr(name, false);
  }

  getInt(name: String): i64? {
    return this.ints.get(name);
  }

  getFloat(name: String): f64? {
    return this.floats.get(name);
  }

  getStr(name: String): String {
    return this.strs.getOr(name, String.new(0, 0));
  }

  hasFlag(name: String): bool {
    return this.seen.getOr(name, false);
  }

  getSubcommand(): String? {
    if (this.subcommand.isEmpty()) return null;
    return this.subcommand;
  }

  hasSubcommand(): bool {
    return !this.subcommand.isEmpty();
  }

  setBoolDefault(name: String, val: bool): void {
    this.bools.put(name, val);
  }

  setIntDefault(name: String, val: i64): void {
    this.ints.put(name, val);
  }

  setFloatDefault(name: String, val: f64): void {
    this.floats.put(name, val);
  }

  setStrDefault(name: String, val: String): void {
    this.strs.put(name, val);
  }

  recordBool(name: String, val: bool): void {
    this.bools.put(name, val);
    this.seen.put(name, true);
  }

  recordInt(name: String, val: i64): void {
    this.ints.put(name, val);
    this.seen.put(name, true);
  }

  recordFloat(name: String, val: f64): void {
    this.floats.put(name, val);
    this.seen.put(name, true);
  }

  recordStr(name: String, val: String): void {
    this.strs.put(name, val);
    this.seen.put(name, true);
  }
}
