// SPDX-License-Identifier: AGPL-3.0-or-later
// Typed CLI flag and subcommand parser (`@modelscript/std/cli/parser`).
// Pure and testable over `Vector<String>` without depending on `process.argv`.
import { Error, ErrorKind } from "@modelscript/std/core/error";
import { Vector } from "@modelscript/std/coll/vector";
import { HashMap } from "@modelscript/std/coll/hash-map";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";
import { parseF64, parseI64 } from "@modelscript/std/text/parse";
import { getEnvironment } from "@modelscript/std/sys/env";
import { CliResult } from "./result";

export enum FlagKind {
  Bool = 0,
  Int = 1,
  Str = 2,
  Float = 3,
}

struct FlagDef {
  longName: String;
  shortName: u8;
  kind: i32;
  defaultInt: i64;
  defaultFloat: f64;
  defaultStr: String;
  envVar: String;
  description: String;
}

function strByteAt(s: String, idx: isize): u8 {
  unsafe {
    return s.data[idx];
  }
}

function cliErr(prefix: u8*, detail: String): Error {
  let buf = new ByteBuffer(64);
  buf.writeString(prefix);
  buf.writeView(detail);
  return Error.withMessage(ErrorKind.InvalidInput, 0, buf.toView());
}

function parseBoolValue(flag: String, val: String): bool throws Error {
  let t1 = String.fromCString("true" as usize);
  let t2 = String.fromCString("1" as usize);
  let f1 = String.fromCString("false" as usize);
  let f2 = String.fromCString("0" as usize);
  if (val.equals(t1) || val.equals(t2)) return true;
  if (val.equals(f1) || val.equals(f2)) return false;
  throw cliErr("cli: invalid boolean value for flag: " as u8*, flag);
}

function parseIntValue(flag: String, val: String): i64 throws Error {
  let parsed = parseI64(val) catch (e) {
    let _e = e;
    throw cliErr("cli: invalid integer value for flag: " as u8*, flag);
  };
  return parsed;
}

function parseFloatValue(flag: String, val: String): f64 throws Error {
  let parsed = parseF64(val) catch (e) {
    let _e = e;
    throw cliErr("cli: invalid float value for flag: " as u8*, flag);
  };
  return parsed;
}

export class CliParser {
  private flags: Vector<FlagDef>;
  private byLong: HashMap<String, isize>;
  private subcommands: HashMap<String, bool>;
  private subcommandList: Vector<String>;
  private subcommandHelps: HashMap<String, String>;

  constructor() {
    this.flags = new Vector<FlagDef>(8);
    this.byLong = new HashMap<String, isize>(16);
    this.subcommands = new HashMap<String, bool>(8);
    this.subcommandList = new Vector<String>(8);
    this.subcommandHelps = new HashMap<String, String>(8);
  }

  private shortByte(shortFlag: String): u8 {
    if (shortFlag.len <= 0) return 0u8;
    return strByteAt(shortFlag, 0);
  }

  addBool(longName: String, shortName: String): void {
    let idx = this.flags.len;
    this.flags.push(FlagDef {
      longName: longName,
      shortName: this.shortByte(shortName),
      kind: FlagKind.Bool as i32,
      defaultInt: 0 as i64,
      defaultFloat: 0.0,
      defaultStr: String.new(0, 0),
      envVar: String.new(0, 0),
      description: String.new(0, 0),
    });
    this.byLong.put(longName, idx);
  }

  addInt(longName: String, shortName: String, defaultVal: i64): void {
    let idx = this.flags.len;
    this.flags.push(FlagDef {
      longName: longName,
      shortName: this.shortByte(shortName),
      kind: FlagKind.Int as i32,
      defaultInt: defaultVal,
      defaultFloat: 0.0,
      defaultStr: String.new(0, 0),
      envVar: String.new(0, 0),
      description: String.new(0, 0),
    });
    this.byLong.put(longName, idx);
  }

  addFloat(longName: String, shortName: String, defaultVal: f64): void {
    let idx = this.flags.len;
    this.flags.push(FlagDef {
      longName: longName,
      shortName: this.shortByte(shortName),
      kind: FlagKind.Float as i32,
      defaultInt: 0 as i64,
      defaultFloat: defaultVal,
      defaultStr: String.new(0, 0),
      envVar: String.new(0, 0),
      description: String.new(0, 0),
    });
    this.byLong.put(longName, idx);
  }

  addStr(longName: String, shortName: String, defaultVal: String): void {
    let idx = this.flags.len;
    this.flags.push(FlagDef {
      longName: longName,
      shortName: this.shortByte(shortName),
      kind: FlagKind.Str as i32,
      defaultInt: 0 as i64,
      defaultFloat: 0.0,
      defaultStr: defaultVal,
      envVar: String.new(0, 0),
      description: String.new(0, 0),
    });
    this.byLong.put(longName, idx);
  }

  addStringWithEnv(
    name: String,
    short: String,
    envVar: String,
    defaultVal: String,
    help: String
  ): void {
    let idx = this.flags.len;
    this.flags.push(FlagDef {
      longName: name,
      shortName: this.shortByte(short),
      kind: FlagKind.Str as i32,
      defaultInt: 0 as i64,
      defaultFloat: 0.0,
      defaultStr: defaultVal,
      envVar: envVar,
      description: help,
    });
    this.byLong.put(name, idx);
  }

  setDescription(longName: String, description: String): void {
    let idx = this.byLong.getOr(longName, -1);
    if (idx < 0) return;
    let def = this.flags.get(idx);
    this.flags.set(idx, FlagDef {
      longName: def.longName,
      shortName: def.shortName,
      kind: def.kind,
      defaultInt: def.defaultInt,
      defaultFloat: def.defaultFloat,
      defaultStr: def.defaultStr,
      envVar: def.envVar,
      description: description,
    });
  }

  addSubcommand(name: String): void {
    if (!this.subcommands.contains(name)) {
      this.subcommandList.push(name);
    }
    this.subcommands.put(name, true);
  }

  addSubcommandWithHelp(name: String, help: String): void {
    this.addSubcommand(name);
    if (help.len > 0) {
      this.subcommandHelps.put(name, help);
    }
  }

  setSubcommandHelp(name: String, help: String): void {
    if (this.subcommands.contains(name)) {
      this.subcommandHelps.put(name, help);
    }
  }

  formatHelp(programName: String): String {
    let buf = new ByteBuffer(256);
    buf.writeString("Usage: " as u8*);
    buf.writeView(programName);
    if (this.subcommandList.len > 0) {
      buf.writeString(" [subcommand]" as u8*);
    }
    if (this.flags.len > 0) {
      buf.writeString(" [options]" as u8*);
    }
    buf.writeString(" [args...]\n" as u8*);

    if (this.subcommandList.len > 0) {
      buf.writeString("\nSubcommands:\n" as u8*);
      for (let i: isize = 0; i < this.subcommandList.len; i += 1) {
        let sub = this.subcommandList.get(i);
        buf.writeString("  " as u8*);
        buf.writeView(sub);
        let help = this.subcommandHelps.getOr(sub, String.new(0, 0));
        if (help.len > 0) {
          buf.writeString("  " as u8*);
          buf.writeView(help);
        }
        buf.writeByte(10);
      }
    }

    if (this.flags.len > 0) {
      buf.writeString("\nOptions:\n" as u8*);
      for (let i: isize = 0; i < this.flags.len; i += 1) {
        let def = this.flags.get(i);
        buf.writeString("  " as u8*);
        if (def.shortName != 0u8) {
          buf.writeByte(45);
          buf.writeByte(def.shortName as i32);
          buf.writeString(", " as u8*);
        } else {
          buf.writeString("    " as u8*);
        }
        buf.writeString("--" as u8*);
        buf.writeView(def.longName);
        if (def.kind == (FlagKind.Int as i32)) {
          buf.writeString(" <int> (default: " as u8*);
          buf.writeDecimalI64(def.defaultInt);
          buf.writeByte(41);
        } else if (def.kind == (FlagKind.Float as i32)) {
          buf.writeString(" <float> (default: " as u8*);
          buf.writeDecimalF64(def.defaultFloat, 6);
          buf.writeByte(41);
        } else if (def.kind == (FlagKind.Str as i32)) {
          buf.writeString(" <str>" as u8*);
          if (def.defaultStr.len > 0) {
            buf.writeString(" (default: " as u8*);
            buf.writeView(def.defaultStr);
            buf.writeByte(41);
          }
          if (def.envVar.len > 0) {
            buf.writeString(" [env: " as u8*);
            buf.writeView(def.envVar);
            buf.writeByte(93);
          }
        }
        if (def.description.len > 0) {
          buf.writeString("  " as u8*);
          buf.writeView(def.description);
        }
        buf.writeByte(10);
      }
    }

    return buf.toView();
  }

  private findShort(ch: u8): isize {
    if (ch == 0u8) return -1;
    for (let i: isize = 0; i < this.flags.len; i += 1) {
      if (this.flags.get(i).shortName == ch) return i;
    }
    return -1;
  }

  private applyFlagWithInlineValue(result: CliResult, def: FlagDef, rawArg: String, val: String): void throws Error {
    if (def.kind == (FlagKind.Bool as i32)) {
      result.recordBool(def.longName, parseBoolValue(rawArg, val));
    } else if (def.kind == (FlagKind.Int as i32)) {
      result.recordInt(def.longName, parseIntValue(rawArg, val));
    } else if (def.kind == (FlagKind.Float as i32)) {
      result.recordFloat(def.longName, parseFloatValue(rawArg, val));
    } else {
      result.recordStr(def.longName, val);
    }
  }

  parse(args: Vector<String>): CliResult throws Error {
    let result = new CliResult();
    for (let i: isize = 0; i < this.flags.len; i += 1) {
      let def = this.flags.get(i);
      if (def.kind == (FlagKind.Bool as i32)) {
        result.setBoolDefault(def.longName, false);
      } else if (def.kind == (FlagKind.Int as i32)) {
        result.setIntDefault(def.longName, def.defaultInt);
      } else if (def.kind == (FlagKind.Float as i32)) {
        result.setFloatDefault(def.longName, def.defaultFloat);
      } else {
        let resolved = def.defaultStr;
        if (def.envVar.len > 0) {
          let envVal = getEnvironment(def.envVar);
          if (envVal != null && envVal.len > 0) {
            resolved = envVal;
          }
        }
        result.setStrDefault(def.longName, resolved);
      }
    }

    let dashDash = String.fromCString("--" as usize);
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
      if (arg.len >= 3 && strByteAt(arg, 0) == 45u8 && strByteAt(arg, 1) == 45u8) {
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
            } else if (def.kind == (FlagKind.Float as i32)) {
              result.recordFloat(def.longName, parseFloatValue(body, val));
            } else {
              result.recordStr(def.longName, val);
            }
          }
        }
        continue;
      }

      // Short flag: -f, -f val, -f=val, or bundled bool flags -ab
      if (arg.len >= 2 && strByteAt(arg, 0) == 45u8) {
        if (arg.len >= 3 && strByteAt(arg, 2) == 61u8) {
          let ch = strByteAt(arg, 1);
          let defIdx = this.findShort(ch);
          let shortView = arg.slice(1, 2);
          if (defIdx < 0) throw cliErr("cli: unknown flag: -" as u8*, shortView);
          let def = this.flags.get(defIdx);
          let val = arg.slice(3, arg.len);
          this.applyFlagWithInlineValue(result, def, shortView, val);
        } else if (arg.len == 2) {
          let ch = strByteAt(arg, 1);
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
            } else if (def.kind == (FlagKind.Float as i32)) {
              result.recordFloat(def.longName, parseFloatValue(shortView, val));
            } else {
              result.recordStr(def.longName, val);
            }
          }
        } else {
          for (let j: isize = 1; j < arg.len; j += 1) {
            let ch = strByteAt(arg, j);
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
