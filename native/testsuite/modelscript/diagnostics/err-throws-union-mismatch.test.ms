// SPDX-License-Identifier: AGPL-3.0-or-later
// expect-error: incompatible error type
struct IoError {
  code: i32;
}

struct ParseError {
  pos: i32;
}

struct NetError {
  status: i32;
}

function fetchNet(): i32 throws NetError {
  throw NetError { status: 500 };
}

function loadConfig(): i32 throws IoError | ParseError {
  return fetchNet();
}

export function main(): i32 {
  return loadConfig() catch 0;
}
