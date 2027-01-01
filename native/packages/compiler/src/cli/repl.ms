// SPDX-License-Identifier: AGPL-3.0-or-later
// `msc repl [--cold]` — interactive stdin REPL with persistent hot-reload
// session by default (Tier 1 in-process scalar evaluator + Tier 2 `--emit=shared`
// `.so` hot-reload via `dlopen`/`dlsym`), keeping `--cold` subprocess fallback.
// Stage-0 safe: zero generics, no `Class*` pointer arrays.
import { alloc } from "@modelscript/std/mem/arena";
import { print } from "@modelscript/std/sys/bootstrap/io";
import { argumentCount, getArgument } from "@modelscript/std/sys/bootstrap/sys";
import { STDIN_DESCRIPTOR, readDescriptor } from "@modelscript/std/sys/pal";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";
import { ReplSession, replBraceDelta, trimReplStr } from "./repl-session";

function readStdinLine(byteBuf: usize): String {
  let out = new ByteBuffer(128);
  while (true) {
    let n = readDescriptor(STDIN_DESCRIPTOR, byteBuf, 1);
    if (n <= 0) {
      if (out.len == 0) return String.new(0, -1); // EOF
      break;
    }
    let ch = 0;
    unsafe { ch = (byteBuf as u8*)[0] as i32; }
    if (ch == 10) break;
    if (ch != 13) out.writeByte(ch as u8);
  }
  return out.toView();
}

function parseReplColdFlag(): bool {
  let argc = argumentCount();
  let i = 1;
  while (i < argc) {
    let buf = alloc(128);
    let n = getArgument(i, buf, 128);
    let arg = String.new(buf, n);
    if (arg.equals("--cold")) return true;
    i += 1;
  }
  return false;
}

export function runCliRepl(): i32 {
  let coldMode = parseReplColdFlag();
  let session = new ReplSession(!coldMode);
  if (!session.init()) {
    return 1;
  }

  let byteBuf = alloc(4);
  let prompt: String = "ms> ";
  let contPrompt: String = "... ";
  let pending = new ByteBuffer(256);
  let braceDepth = 0;

  if (coldMode) {
    print("ModelScript REPL (cold) — type :help for commands, :quit to exit\n" as usize, 67);
  } else {
    print("ModelScript REPL (persist) — type :help for commands, :quit to exit\n" as usize, 70);
  }

  while (true) {
    if (braceDepth > 0) {
      print(contPrompt.data as usize, contPrompt.len as usize);
    } else {
      print(prompt.data as usize, prompt.len as usize);
    }
    let raw = readStdinLine(byteBuf);
    if (!raw.isValid() || raw.len < 0) {
      print("\n" as usize, 1);
      break;
    }
    let line = trimReplStr(raw);

    // Multi-line block continuation: accumulate until `{` and `}` balance.
    if (braceDepth > 0) {
      if (line.len > 0) {
        pending.writeByte(10);
        pending.writeView(line);
        braceDepth += replBraceDelta(line);
      }
      if (braceDepth <= 0) {
        braceDepth = 0;
        let full = trimReplStr(pending.toView());
        pending.clear();
        if (full.len > 0) session.evalLine(full);
      }
      continue;
    }

    if (line.len == 0) continue;

    if (line.equals(":quit") || line.equals(":q")) {
      break;
    }
    if (line.equals(":reset")) {
      session.reset();
      print("session reset\n" as usize, 14);
      continue;
    }
    if (line.equals(":help")) {
      session.cmdHelp();
      continue;
    }
    if (line.equals(":vars")) {
      session.cmdVars();
      continue;
    }
    if (line.equals(":reload")) {
      session.cmdReload();
      continue;
    }
    if (line.startsWith(":load ")) {
      session.cmdLoad(line.slice(6, line.len));
      continue;
    }
    if (line.equals(":load")) {
      session.cmdLoad("");
      continue;
    }
    if (line.startsWith(":type ")) {
      session.cmdType(line.slice(6, line.len));
      continue;
    }
    if (line.equals(":type")) {
      session.cmdType("");
      continue;
    }
    if (line.startsWith(":time ")) {
      session.cmdTime(line.slice(6, line.len));
      continue;
    }
    if (line.equals(":time")) {
      session.cmdTime("");
      continue;
    }
    if (line.startsWith(":inspect ")) {
      session.cmdInspect(line.slice(9, line.len));
      continue;
    }
    if (line.equals(":inspect")) {
      session.cmdInspect("");
      continue;
    }

    let delta = replBraceDelta(line);
    if (delta > 0) {
      pending.clear();
      pending.writeView(line);
      braceDepth = delta;
      continue;
    }

    session.evalLine(line);
  }

  session.close();
  return 0;
}
