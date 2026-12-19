// SPDX-License-Identifier: AGPL-3.0-or-later
// Wave S14 Track 2A: union complement narrowing on 2-member, 3-member, and nullable unions.

struct TagA {
  a: i32;
}

struct TagB {
  b: i32;
}

struct TagC {
  c: i32;
}

function earlyExitTwo(u: TagA | TagB): i32 {
  if (u is TagA) return u.a + 10;
  return u.b + 20;
}

function negBranchTwo(u: TagA | TagB): i32 {
  if (!(u is TagA)) {
    return u.b + 100;
  }
  return u.a + 1;
}

function negEarlyExitTwo(u: TagA | TagB): i32 {
  if (!(u is TagA)) return u.b + 200;
  return u.a + 2;
}

function takeBC(u: TagB | TagC): i32 {
  if (u is TagB) return u.b * 10;
  return u.c * 100;
}

function earlyExitThreeToSubset(u: TagA | TagB | TagC): i32 {
  if (u is TagA) return u.a;
  return takeBC(u);
}

function earlyExitThreeChain(u: TagA | TagB | TagC): i32 {
  if (u is TagA) return u.a + 1;
  if (u is TagB) return u.b + 2;
  return u.c + 3;
}

function negBranchThree(u: TagA | TagB | TagC): i32 {
  if (!(u is TagA)) {
    if (u is TagB) return u.b + 20;
    return u.c + 30;
  }
  return u.a + 10;
}

function elseChainThree(u: TagA | TagB | TagC): i32 {
  if (u is TagA) {
    return u.a;
  } else {
    if (u is TagB) {
      return u.b * 2;
    } else {
      return u.c * 3;
    }
  }
}

function nullableEarlyExit(u: TagA | TagB | null): i32 {
  if (u == null) return -1;
  if (u is TagA) return u.a + 5;
  return u.b + 6;
}

function switchUnion(u: TagA | TagB): i32 {
  switch (u) {
    TagA => { return u.a + 10; }
    TagB => { return u.b + 20; }
  }
  return -1;
}

function switchUnionBind(u: TagA | TagB): i32 {
  switch (u) {
    TagA(x) => { return x.a + 100; }
    TagB(y) => { return y.b + 200; }
  }
  return -1;
}

export function test_two_member_complement(): i32 {
  let a: TagA | TagB = TagA { a: 3 };
  let b: TagA | TagB = TagB { b: 4 };
  if (earlyExitTwo(a) != 13) return 1;
  if (earlyExitTwo(b) != 24) return 2;
  if (negBranchTwo(a) != 4) return 3;
  if (negBranchTwo(b) != 104) return 4;
  if (negEarlyExitTwo(a) != 5) return 5;
  if (negEarlyExitTwo(b) != 204) return 6;
  return 0;
}

export function test_three_member_complement(): i32 {
  let a: TagA | TagB | TagC = TagA { a: 5 };
  let b: TagA | TagB | TagC = TagB { b: 6 };
  let c: TagA | TagB | TagC = TagC { c: 7 };

  if (earlyExitThreeToSubset(a) != 5) return 1;
  if (earlyExitThreeToSubset(b) != 60) return 2;
  if (earlyExitThreeToSubset(c) != 700) return 3;

  if (earlyExitThreeChain(a) != 6) return 4;
  if (earlyExitThreeChain(b) != 8) return 5;
  if (earlyExitThreeChain(c) != 10) return 6;

  if (negBranchThree(a) != 15) return 7;
  if (negBranchThree(b) != 26) return 8;
  if (negBranchThree(c) != 37) return 9;

  if (elseChainThree(a) != 5) return 10;
  if (elseChainThree(b) != 12) return 11;
  if (elseChainThree(c) != 21) return 12;
  return 0;
}

export function test_nullable_complement(): i32 {
  if (nullableEarlyExit(null) != -1) return 1;
  if (nullableEarlyExit(TagA { a: 10 }) != 15) return 2;
  if (nullableEarlyExit(TagB { b: 20 }) != 26) return 3;
  if (switchUnion(TagA { a: 5 }) != 15) return 4;
  if (switchUnion(TagB { b: 6 }) != 26) return 5;
  if (switchUnionBind(TagA { a: 5 }) != 105) return 6;
  if (switchUnionBind(TagB { b: 6 }) != 206) return 7;
  return 0;
}
