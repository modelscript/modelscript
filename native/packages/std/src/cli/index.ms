// SPDX-License-Identifier: AGPL-3.0-or-later
// Typed CLI flag and subcommand parser (`@modelscript/std/cli`).
// Pure and testable over `Vector<StringView>` without depending on `process.argv`.
import { Error, ErrorKind } from "@modelscript/std/core/error";
import { Vector } from "@modelscript/std/coll/vector";
import { HashMap } from "@modelscript/std/coll/hash-map";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { StringView } from "@modelscript/std/text/string-view";
import { parseI64 } from "@modelscript/std/text/parse";

export enum FlagKind {
  Bool = 0,
  Int = 1,
  Str = 2,
}

struct FlagDef {
  longName: StringView;
  shortName: u8;
  kind: i32;
  defaultInt: i64;
  defaultStr: StringView;
}

function cliErr(prefix: u8*, detail: StringView): Error {
  let buf = new ByteBuffer(64);
  buf.writeString(prefix);
  buf.writeView(detail);
  return Error.withMessage(ErrorKind.InvalidInput, 0, buf.toView());
}

function parseBoolValue(flag: StringView, val: StringView): bool throws Error {
  let t1 = StringView.fromCString("true" as usize);
  let t2 = StringView.fromCString("1" as usize);
  let f1 = StringView.fromCString("false" as usize);
  let f2 = StringView.fromCString("0" as usize);
  if (val.equals(t1) || val.equals(t2)) return true;
  if (val.equals(f1) || val.equals(f2)) return false;
  throw cliErr("cli: invalid boolean value for flag: " as u8*, flag);
}

function parseIntValue(flag: StringView, val: StringView): i64 throws Error {
  let parsed = parseI64(val) catch (e) {
    throw cliErr("cli: invalid integer value for flag: " as u8*, flag);
  };
  return parsed;
}

export class CliResult {
  subcommand: StringView;
  positionals: Vector<StringView>;
  private bools: HashMap<StringView, bool>;
  private ints: HashMap<StringView, i64>;
  private strs: HashMap<StringView, StringView>;
  private seen: HashMap<StringView, bool>;

  constructor() {
    this.subcommand = StringView.new(0, 0);
    this.positionals = new Vector<StringView>(8);
    this.bools = new HashMap<StringView, bool>(16);
    this.ints = new HashMap<StringView, i64>(16);
    this.strs = new HashMap<StringView, StringView>(16);
    this.seen = new HashMap<StringView, bool>(16);
  }

  getBool(name: StringView): bool {
    return this.bools.getOr(name, false);
  }

  getInt(name: StringView): i64 {
    return this.ints.getOr(name, 0 as i64);
  }

  getStr(name: StringView): StringView {
    return this.strs.getOr(name, StringView.new(0, 0));
  }

  hasFlag(name: StringView): bool {
    return this.seen.getOr(name, false);
  }

  setBoolDefault(name: StringView, val: bool): void {
    this.bools.put(name, val);
  }

  setIntDefault(name: StringView, val: i64): void {
    this.ints.put(name, val);
  }

  setStrDefault(name: StringView, val: StringView): void {
    this.strs.put(name, val);
  }

  recordBool(name: StringView, val: bool): void {
    this.bools.put(name, val);
    this.seen.put(name, true);
  }

  recordInt(name: StringView, val: i64): void {
    this.ints.put(name, val);
    this.seen.put(name, true);
  }

  recordStr(name: StringView, val: StringView): void {
    this.strs.put(name, val);
    this.seen.put(name, true);
  }
}

export class CliParser {
  private flags: Vector<FlagDef>;
  private byLong: HashMap<StringView, isize>;
  private subcommands: HashMap<StringView, bool>;

  constructor() {
    this.flags = new Vector<FlagDef>(8);
    this.byLong = new HashMap<StringView, isize>(16);
    this.subcommands = new HashMap<StringView, bool>(8);
  }

  private shortByte(shortFlag: StringView): u8 {
    if (shortFlag.len <= 0) return 0u8;
    return shortFlag.data[0];
  }

  addBool(longName: StringView, shortName: StringView): void {
    let idx = this.flags.len;
    this.flags.push(FlagDef {
      longName: longName,
      shortName: this.shortByte(shortName),
      kind: FlagKind.Bool as i32,
      defaultInt: 0 as i64,
      defaultStr: StringView.new(0, 0),
    });
    this.byLong.put(longName, idx);
  }

  addInt(longName: StringView, shortName: StringView, defaultVal: i64): void {
    let idx = this.flags.len;
    this.flags.push(FlagDef {
      longName: longName,
      shortName: this.shortByte(shortName),
      kind: FlagKind.Int as i32,
      defaultInt: defaultVal,
      defaultStr: StringView.new(0, 0),
    });
    this.byLong.put(longName, idx);
  }

  addStr(longName: StringView, shortName: StringView, defaultVal: StringView): void {
    let idx = this.flags.len;
    this.flags.push(FlagDef {
      longName: longName,
      shortName: this.shortByte(shortName),
      kind: FlagKind.Str as i32,
      defaultInt: 0 as i64,
      defaultStr: defaultVal,
    });
    this.byLong.put(longName, idx);
  }

  addSubcommand(name: StringView): void {
    this.subcommands.put(name, true);
  }

  private findShort(ch: u8): isize {
    if (ch == 0u8) return -1;
    for (let i: isize = 0; i < this.flags.len; i += 1) {
      if (this.flags.get(i).shortName == ch) return i;
    }
    return -1;
  }

  private applyFlagWithInlineValue(result: CliResult, def: FlagDef, rawArg: StringView, val: StringView): void throws Error {
    if (def.kind == (FlagKind.Bool as i32)) {
      result.recordBool(def.longName, parseBoolValue(rawArg, val));
    } else if (def.kind == (FlagKind.Int as i32)) {
      result.recordInt(def.longName, parseIntValue(rawArg, val));
    } else {
      result.recordStr(def.longName, val);
    }
  }

  parse(args: Vector<StringView>): CliResult throws Error {
    let result = new CliResult();
    for (let i: isize = 0; i < this.flags.len; i += 1) {
      let def = this.flags.get(i);
      if (def.kind == (FlagKind.Bool as i32)) {
        result.setBoolDefault(def.longName, false);
      } else if (def.kind == (FlagKind.Int as i32)) {
        result.setIntDefault(def.longName, def.defaultInt);
      } else {
        result.setStrDefault(def.longName, def.defaultStr);
      }
    }

    let dashDash = StringView.fromCString("--" as usize);
    let afterEnd = false;
    let i: isize = 0;

    while (i < args.len) {
      let arg = args.get(i);
      i += 1;

      if (afterEnd) {
        result.positionals.push(arg);
        continue;
      }

      if (arg.equals(dashDash)) {
        afterEnd = true;
        continue;
      }

      // Long flag: --name or --name=value
      if (arg.len >= 3 && arg.data[0] == 45u8 && arg.data[1] == 45u8) {
        let body = arg.slice(2, arg.len);
        let eqIdx = body.indexOf(61u8);
        if (eqIdx >= 0) {
          let name = body.slice(0, eqIdx);
          let val = body.slice(eqIdx + 1, body.len);
          let defIdx = this.byLong.getOr(name, -1);
          if (defIdx < 0) throw cliErr("cli: unknown flag: --" as u8*, name);
          let def = this.flags.get(defIdx);
          this.applyFlagWithInlineValue(result, def, name, val);
        } else {
          let defIdx = this.byLong.getOr(body, -1);
          if (defIdx < 0) throw cliErr("cli: unknown flag: --" as u8*, body);
          let def = this.flags.get(defIdx);
          if (def.kind == (FlagKind.Bool as i32)) {
            result.recordBool(def.longName, true);
          } else {
            if (i >= args.len) throw cliErr("cli: missing value for flag: --" as u8*, body);
            let val = args.get(i);
            i += 1;
            if (def.kind == (FlagKind.Int as i32)) {
              result.recordInt(def.longName, parseIntValue(body, val));
            } else {
              result.recordStr(def.longName, val);
            }
          }
        }
        continue;
      }

      // Short flag: -f, -f val, -f=val, or bundled bool flags -ab
      if (arg.len >= 2 && arg.data[0] == 45u8) {
        if (arg.len >= 3 && arg.data[2] == 61u8) {
          let ch = arg.data[1];
          let defIdx = this.findShort(ch);
          let shortView = arg.slice(1, 2);
          if (defIdx < 0) throw cliErr("cli: unknown flag: -" as u8*, shortView);
          let def = this.flags.get(defIdx);
          let val = arg.slice(3, arg.len);
          this.applyFlagWithInlineValue(result, def, shortView, val);
        } else if (arg.len == 2) {
          let ch = arg.data[1];
          let defIdx = this.findShort(ch);
          let shortView = arg.slice(1, 2);
          if (defIdx < 0) throw cliErr("cli: unknown flag: -" as u8*, shortView);
          let def = this.flags.get(defIdx);
          if (def.kind == (FlagKind.Bool as i32)) {
            result.recordBool(def.longName, true);
          } else {
            if (i >= args.len) throw cliErr("cli: missing value for flag: -" as u8*, shortView);
            let val = args.get(i);
            i += 1;
            if (def.kind == (FlagKind.Int as i32)) {
              result.recordInt(def.longName, parseIntValue(shortView, val));
            } else {
              result.recordStr(def.longName, val);
            }
          }
        } else {
          for (let j: isize = 1; j < arg.len; j += 1) {
            let ch = arg.data[j];
            let defIdx = this.findShort(ch);
            let shortView = arg.slice(j, j + 1);
            if (defIdx < 0) throw cliErr("cli: unknown flag: -" as u8*, shortView);
            let def = this.flags.get(defIdx);
            if (def.kind != (FlagKind.Bool as i32)) {
              throw cliErr("cli: missing value for flag: -" as u8*, shortView);
            }
            result.recordBool(def.longName, true);
          }
        }
        continue;
      }

      // Positional or subcommand
      if (result.subcommand.isEmpty() && result.positionals.len == 0 && this.subcommands.contains(arg)) {
        result.subcommand = arg;
      } else {
        result.positionals.push(arg);
      }
    }

    return result;
  }
}
