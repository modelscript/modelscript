// SPDX-License-Identifier: AGPL-3.0-or-later
// Tests generic tagged enums (`enum Either<L, R> { Left(L), Right(R) }`)
// instantiated with multiple concrete type argument combinations and matched exhaustively.
import { StringView } from "@modelscript/std/text/string-view";

enum Either<L, R> {
  Left(L),
  Right(R),
}

enum Outcome<T, E> {
  Empty,
  Pair(T, i32),
  Err(E),
}

function scoreNumEither(e: Either<i32, f64>): i32 {
  switch (e) {
    Left(n) => { return n * 2; }
    Right(x) => { return (x * 10.0) as i32; }
  }
  return 0;
}

function scoreTextEither(e: Either<StringView, i32>): i32 {
  return switch (e) {
    Either.Left(s) => s.len as i32,
    Either.Right(n) => n + 100,
  };
}

function scoreOutcome(o: Outcome<f64, i32>): i32 {
  switch (o) {
    Empty => { return 0; }
    Pair(v, k) => { return (v as i32) + k; }
    Err(code) => { return -code; }
  }
  return 0;
}

export function test_generic_tagged_enum(): i32 {
  let a = Either<i32, f64>.Left(21);
  let b = Either<i32, f64>.Right(3.5);
  if (scoreNumEither(a) != 42) return 1;
  if (scoreNumEither(b) != 35) return 2;

  let c = Either<StringView, i32>.Left(StringView.fromCString("modelscript" as usize));
  let d = Either<StringView, i32>.Right(7);
  if (scoreTextEither(c) != 11) return 3;
  if (scoreTextEither(d) != 107) return 4;

  // Direct switch on unannotated local of generic tagged enum
  let localRes = 0;
  switch (a) {
    Left(v) if v > 10 => { localRes = v + 1; }
    Left(v) => { localRes = v; }
    Right(_) => { localRes = -1; }
  }
  if (localRes != 22) return 5;

  // Generic tagged enum with unit + multi-field payload variants
  if (scoreOutcome(Outcome<f64, i32>.Empty) != 0) return 6;
  if (scoreOutcome(Outcome<f64, i32>.Pair(9.5, 3)) != 12) return 7;
  if (scoreOutcome(Outcome<f64, i32>.Err(4)) != -4) return 8;

  return 0;
}
