// SPDX-License-Identifier: AGPL-3.0-or-later
// Track S10A tests: `@derive(Eq, Hash, Display, Clone)` on value structs, classes, and tagged enums,
// including multiple `@derive(...)` annotations, user method override preservation, template string
// `Display` interpolation, and `@derive(Eq, Hash)` keys in `HashMap<K, V>`.
import { arenaInit } from "@modelscript/std/mem/arena";
import { Eq, Display } from "@modelscript/std/core/ops";
import { HashMap } from "@modelscript/std/coll/hash-map";
import { ByteBuffer, String, StringView } from "@modelscript/std/text";

@derive(Eq, Hash, Display, Clone)
struct Point {
  x: i32;
  y: i32;
}

@derive(Eq)
@derive(Hash)
@derive(Display)
@derive(Clone)
struct NamedVal {
  name: String;
  weight: f64;
  active: bool;
}

@derive(Eq, Hash, Display, Clone)
struct Nested {
  origin: Point;
  label: String;
}

@derive(Eq, Hash, Display, Clone)
struct EmptyStruct {}

@derive(Eq, Hash, Display, Clone)
class User {
  id: i32;
  name: String;

  constructor(id: i32, name: String) {
    this.id = id;
    this.name = name;
  }
}

@derive(Eq, Display, Clone)
struct CustomDisplay {
  code: i32;

  toString(): String {
    return `CUSTOM(${this.code})`;
  }
}

@derive(Eq, Hash, Display, Clone)
enum Cmd {
  Stop,
  Move(dx: i32, dy: i32),
  Label(msg: StringView),
  Scale(f64),
}

// Forward reference: struct declared BEFORE tagged enum it contains.
@derive(Eq, Hash, Display, Clone)
struct Packet {
  seq: i32;
  cmd: Cmd;
}

@derive(Hash, Display, Clone)
class BaseRec {
  kind: i32;
}

@derive(Eq, Hash, Display, Clone)
class SubRec extends BaseRec {
  val: i32;
}

export function test_derive_struct_all(): i32 {
  arenaInit(16);

  let a = Point { x: 3, y: 4 };
  let b = Point { x: 3, y: 4 };
  let c = Point { x: 3, y: 5 };

  // Eq (`==`, `!=`, `.equals`)
  if (!a.equals(b)) return 1;
  if (!(a == b)) return 2;
  if (a != b) return 3;
  if (a.equals(c)) return 4;
  if (a == c) return 5;
  if (!(a != c)) return 6;

  // Hash
  if (a.hash() != b.hash()) return 7;
  if (a.hash() == c.hash()) return 8;

  // Display + template string interpolation
  let s = a.toString();
  if (!(s == "Point { x: 3, y: 4 }")) return 9;
  let ts = `p=${a}`;
  if (!(ts == "p=Point { x: 3, y: 4 }")) return 10;

  // Clone (value copy independence)
  let d = a.clone();
  if (!(d == a)) return 11;
  d.x = 99;
  if (a.x != 3) return 12;
  if (d == a) return 13;

  // Empty struct
  let e1 = EmptyStruct {};
  let e2 = EmptyStruct {};
  if (!(e1 == e2)) return 14;
  if (!(e1.toString() == "EmptyStruct {}")) return 15;
  if (e1.hash() != e2.hash()) return 16;

  // Multi-annotation @derive + String/f64/bool fields
  let n1 = NamedVal { name: "alpha", weight: 2.5, active: true };
  let n2 = NamedVal { name: "alpha", weight: 2.5, active: true };
  let n3 = NamedVal { name: "alpha", weight: -0.0, active: false };
  let n4 = NamedVal { name: "alpha", weight: 0.0, active: false };
  if (!(n1 == n2)) return 17;
  if (n1.hash() != n2.hash()) return 18;
  // -0.0 and +0.0 hash identically
  if (n3.hash() != n4.hash()) return 19;
  if (n1 == n3) return 20;
  let ns = n1.toString();
  if (!(ns == "NamedVal { name: alpha, weight: 2.500000, active: true }")) return 21;

  // Nested derived struct
  let nx1 = Nested { origin: Point { x: 1, y: 2 }, label: "hi" };
  let nx2 = nx1.clone();
  if (!(nx1 == nx2)) return 22;
  if (nx1.hash() != nx2.hash()) return 23;
  if (!(nx1.toString() == "Nested { origin: Point { x: 1, y: 2 }, label: hi }")) return 24;

  return 0;
}

export function test_derive_class_and_inheritance(): i32 {
  arenaInit(16);

  let u1 = new User(7, "alice");
  let u2 = new User(7, "alice");
  let u3 = new User(8, "bob");

  if (!u1.equals(u2)) return 1;
  if (!(u1 == u2)) return 2;
  if (u1 == u3) return 3;
  if (u1.hash() != u2.hash()) return 4;
  if (u1.hash() == u3.hash()) return 5;
  if (!(u1.toString() == "User { id: 7, name: alice }")) return 6;
  if (!(`u=${u1}` == "u=User { id: 7, name: alice }")) return 7;

  // Clone creates a distinct class instance
  let u4 = u1.clone();
  if (!(u4 == u1)) return 8;
  u4.id = 42;
  if (u1.id != 7) return 9;
  if (u4 == u1) return 10;

  // Subclass derives over inherited + own fields
  let s1 = SubRec { kind: 2, val: 10 };
  let s2 = SubRec { kind: 2, val: 10 };
  let s3 = SubRec { kind: 1, val: 10 };
  if (!(s1 == s2)) return 11;
  if (s1 == s3) return 12;
  if (s1.hash() != s2.hash()) return 13;
  if (!(s1.toString() == "SubRec { kind: 2, val: 10 }")) return 14;
  let s4 = s1.clone();
  s4.kind = 9;
  if (s1.kind != 2) return 15;

  return 0;
}

export function test_derive_tagged_enum_and_override(): i32 {
  arenaInit(16);

  let stop1 = Cmd.Stop;
  let stop2 = Cmd.Stop;
  let m1 = Cmd.Move(3, 4);
  let m2 = Cmd.Move(3, 4);
  let m3 = Cmd.Move(3, 9);
  let l1 = Cmd.Label("go");
  let l2 = Cmd.Label("go");
  let l3 = Cmd.Label("no");
  let sc1 = Cmd.Scale(1.5);
  let sc2 = Cmd.Scale(1.5);

  // Eq
  if (!(stop1 == stop2)) return 1;
  if (stop1 == m1) return 2;
  if (!(m1 == m2)) return 3;
  if (m1 == m3) return 4;
  if (!(l1 == l2)) return 5;
  if (l1 == l3) return 6;
  if (!(sc1 == sc2)) return 7;

  // Hash
  if (stop1.hash() != stop2.hash()) return 8;
  if (m1.hash() != m2.hash()) return 9;
  if (m1.hash() == m3.hash()) return 10;
  if (l1.hash() != l2.hash()) return 11;
  if (l1.hash() == l3.hash()) return 12;

  // Display + template interpolation
  if (!(stop1.toString() == "Cmd.Stop")) return 13;
  if (!(m1.toString() == "Cmd.Move(3, 4)")) return 14;
  if (!(l1.toString() == "Cmd.Label(go)")) return 15;
  if (!(sc1.toString() == "Cmd.Scale(1.500000)")) return 16;
  if (!(`cmd=${m1}` == "cmd=Cmd.Move(3, 4)")) return 17;

  // Clone
  let mClone = m1.clone();
  if (!(mClone == m1)) return 18;
  let lClone = l1.clone();
  if (!(lClone == l1)) return 19;
  let stopClone = stop1.clone();
  if (!(stopClone == stop1)) return 20;

  // Nested tagged enum in struct
  let pk1 = Packet { seq: 5, cmd: Cmd.Move(1, 2) };
  let pk2 = pk1.clone();
  if (!(pk1 == pk2)) return 21;
  if (pk1.hash() != pk2.hash()) return 22;
  if (!(pk1.toString() == "Packet { seq: 5, cmd: Cmd.Move(1, 2) }")) return 23;

  // Explicit user method overrides derived method
  let cd = CustomDisplay { code: 77 };
  if (!(cd.toString() == "CUSTOM(77)")) return 24;
  if (!(`x=${cd}` == "x=CUSTOM(77)")) return 25;
  let cd2 = cd.clone();
  if (!(cd2 == cd)) return 26;

  return 0;
}

export function test_derive_hashmap_key(): i32 {
  arenaInit(16);

  let map = new HashMap<Point, i32>(8);
  let k1 = Point { x: 1, y: 2 };
  let k2 = Point { x: 3, y: 4 };
  let k3 = Point { x: 1, y: 2 };

  map.put(k1, 100);
  map.put(k2, 200);
  if (!map.contains(k3)) return 1;
  if (map.getOr(k3, -1) != 100) return 2;
  if (map.getOr(k2, -1) != 200) return 3;
  if (map.getOr(Point { x: 9, y: 9 }, -1) != -1) return 4;

  // Overwrite via equal derived key
  map.put(k3, 150);
  if (map.getOr(k1, -1) != 150) return 5;
  if (map.len != 2) return 6;

  // Tagged enum as HashMap key
  let cmap = new HashMap<Cmd, i32>(8);
  cmap.put(Cmd.Stop, 1);
  cmap.put(Cmd.Move(2, 3), 2);
  cmap.put(Cmd.Label("ok"), 3);
  if (cmap.getOr(Cmd.Stop, -1) != 1) return 7;
  if (cmap.getOr(Cmd.Move(2, 3), -1) != 2) return 8;
  if (cmap.getOr(Cmd.Label("ok"), -1) != 3) return 9;
  if (cmap.getOr(Cmd.Move(2, 4), -1) != -1) return 10;

  return 0;
}
