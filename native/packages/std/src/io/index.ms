// SPDX-License-Identifier: AGPL-3.0-or-later
// Portable standard I/O namespace barrel (`@modelscript/std/io`).
export { print, printError, printView, printErrorView, printLine } from "../sys/bootstrap/io";
import { printErrorView, printLine } from "../sys/bootstrap/io";
import { String } from "@modelscript/std/text/string";

export function println(text: String): void {
  printLine(text);
}

export function eprint(text: String): void {
  printErrorView(text);
}

export function eprintln(text: String): void {
  printErrorView(text);
  printErrorView("\n");
}
export {
  InputStream,
  OutputStream,
  Seek,
  copyStream,
  readAllToView,
  readExact,
  readToEnd,
  writeAll,
  writeCString,
  writeLine,
} from "./stream";
export { BufferedInputStream, BufferedOutputStream, LinesIter } from "./buffered";
export { LimitInputStream, MultiOutputStream, TeeInputStream } from "./combinators";
export { DescriptorInputStream, DescriptorOutputStream, stdin } from "./descriptor";
export { BufferOutputStream, SliceInputStream } from "./memory";
export { DataReader, DataWriter } from "./data";
