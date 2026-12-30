// SPDX-License-Identifier: AGPL-3.0-or-later
// Portable filesystem namespace barrel (`@modelscript/std/fs`).
export { readFile, writeFile, readFileToStringView } from "../sys/bootstrap/fs";
export { Directory, DirectoryEntry, File, FileMetadata, TempFile } from "./file";
export { glob, globMatch } from "./glob";
export { Path } from "./path";
