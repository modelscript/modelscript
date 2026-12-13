// SPDX-License-Identifier: AGPL-3.0-or-later
import {
  alloc,
  arenaInit,
  host_arg_count,
  host_arg_get,
  host_print,
  host_read_file,
  printChar,
  printI32,
} from "../src/arena";
import {
  AstNode,
  NK_FN,
  NK_GLOBAL_LET,
  NK_IMPORT,
  NK_STRUCT,
} from "../src/ast";
import { tokenize } from "../src/lexer";
import { parseProgram } from "../src/parser";

export function main(): i32 {
  arenaInit(32);
  if (host_arg_count() < 1) return 1;

  let pathBuf = alloc(512);
  let pathLen = host_arg_get(0, pathBuf, 512);
  if (pathLen <= 0) return 1;

  let srcBuf = alloc(262144); // 256 KB max
  let srcLen = host_read_file(pathBuf, pathLen, srcBuf, 262144);
  if (srcLen < 0) return 2;

  let stream = tokenize(srcBuf, srcLen);
  let progPtr = parseProgram(stream);

  let cur = changetype<AstNode>(progPtr).firstChild;
  let count = 0;
  while (cur != 0) {
    let node = changetype<AstNode>(cur);
    printI32(node.kind);
    printChar(32); // ' '
    if (
      (node.kind == NK_FN ||
        node.kind == NK_STRUCT ||
        node.kind == NK_GLOBAL_LET ||
        node.kind == NK_IMPORT) &&
      node.nameLen > 0
    ) {
      host_print(node.namePtr, node.nameLen);
    }
    printChar(10); // '\n'
    count += 1;
    cur = node.next;
  }
  printI32(count);
  printChar(10);
  return 0;
}
