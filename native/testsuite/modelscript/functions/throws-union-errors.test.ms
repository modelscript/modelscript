// SPDX-License-Identifier: AGPL-3.0-or-later
// Multi-error sets (`throws A | B`), order-independence, subset propagation,
// `catch (e)` with `is` narrowing, and `try { ... } catch (e)` with multiple error types.

struct IoError {
  code: i32;
}

struct ParseError {
  pos: i32;
}

struct NetError {
  status: i32;
}

function readDisk(x: i32): i32 throws IoError {
  if (x < 0) {
    let c = 0 - x;
    throw IoError { code: c };
  }
  return x + 10;
}

function parseInt(x: i32): i32 throws ParseError {
  if (x == 15) throw ParseError { pos: 7 };
  return x * 2;
}

function fetchNet(x: i32): i32 throws NetError {
  if (x == 99) throw NetError { status: 503 };
  return x;
}

// Implicit propagation of `throws IoError` and `throws ParseError` into `throws IoError | ParseError`
function loadConfig(x: i32): i32 throws IoError | ParseError {
  let raw = readDisk(x);
  return parseInt(raw);
}

// Order-independent `throws ParseError | IoError` calling `throws IoError | ParseError`
function loadConfigReversed(x: i32): i32 throws ParseError | IoError {
  if (x == 100) throw IoError { code: 404 };
  if (x == 200) throw ParseError { pos: 12 };
  return loadConfig(x);
}

// Subset union propagation: `throws IoError | ParseError` into `throws IoError | ParseError | NetError`
function loadAll(x: i32): i32 throws IoError | ParseError | NetError {
  let a = fetchNet(x);
  return loadConfig(a);
}

export function test_multi_error_propagation_and_catch(): i32 {
  // Happy path
  let ok = loadConfig(2) catch -1;
  if (ok != 24) return 1;

  // IoError from readDisk(-3)
  let c1 = 0;
  let r1 = loadConfig(-3) catch (e) {
    if (e is IoError) {
      c1 = e.code;
    } else if (e is ParseError) {
      c1 = e.pos + 1000;
    }
  };
  if (c1 != 3) return 2 + r1;

  // ParseError from parseInt(5 + 10 = 15)
  let c2 = 0;
  let r2 = loadConfig(5) catch (e) {
    if (e is IoError) {
      c2 = e.code + 1000;
    } else if (e is ParseError) {
      c2 = e.pos;
    }
  };
  if (c2 != 7) return 3 + r2;

  return 0;
}

export function test_order_independent_and_direct_throws(): i32 {
  let c1 = 0;
  let r1 = loadConfigReversed(100) catch (e) {
    if (e is IoError) c1 = e.code;
    else c1 = -1;
  };
  if (c1 != 404) return 1 + r1;

  let c2 = 0;
  let r2 = loadConfigReversed(200) catch (e) {
    if (e is ParseError) c2 = e.pos;
    else c2 = -1;
  };
  if (c2 != 12) return 2 + r2;

  let c3 = 0;
  let r3 = loadConfigReversed(-9) catch (e) {
    if (e is IoError) c3 = e.code;
    else c3 = -1;
  };
  if (c3 != 9) return 3 + r3;

  return 0;
}

export function test_subset_union_propagation(): i32 {
  let c1 = 0;
  let r1 = loadAll(99) catch (e) {
    if (e is NetError) c1 = e.status;
    else c1 = -1;
  };
  if (c1 != 503) return 1 + r1;

  let c2 = 0;
  let r2 = loadAll(-4) catch (e) {
    if (e is IoError) c2 = e.code;
    else c2 = -1;
  };
  if (c2 != 4) return 2 + r2;

  let c3 = 0;
  let r3 = loadAll(5) catch (e) {
    if (e is ParseError) c3 = e.pos;
    else c3 = -1;
  };
  if (c3 != 7) return 3 + r3;

  return 0;
}

export function test_try_block_multiple_error_types(): i32 {
  let out1 = 0;
  try {
    let raw = readDisk(-6);
    out1 = parseInt(raw);
  } catch (e) {
    if (e is IoError) {
      out1 = e.code + 100;
    } else if (e is ParseError) {
      out1 = e.pos + 200;
    }
  }
  if (out1 != 106) return 1;

  let out2 = 0;
  try {
    let raw = readDisk(5);
    out2 = parseInt(raw);
  } catch (e) {
    if (e is IoError) {
      out2 = e.code + 100;
    } else if (e is ParseError) {
      out2 = e.pos + 200;
    }
  }
  if (out2 != 207) return 2;

  return 0;
}
