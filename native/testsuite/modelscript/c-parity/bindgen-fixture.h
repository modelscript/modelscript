/* SPDX-License-Identifier: AGPL-3.0-or-later */
#ifndef BINDGEN_FIXTURE_H
#define BINDGEN_FIXTURE_H

#define FIXTURE_MAGIC 42
#define FIXTURE_MASK 0xFF
#define FIXTURE_BIG 0x100000000LL

typedef unsigned int fixture_u32;

enum FixtureKind {
  FIXTURE_NONE = 0,
  FIXTURE_TEXT = 1,
  FIXTURE_BIN = 4,
};

struct HeaderBits {
  unsigned flags : 3;
  unsigned kind : 5;
  unsigned reserved : 24;
};

struct Packet {
  unsigned int len;
  unsigned char data[];
};

union WordBox {
  int i;
  float f;
};

typedef struct {
  int x;
  int y;
} Point2D;

int fixture_format(char *restrict out, unsigned long cap, const char *fmt, ...);
__int128 fixture_wide_add(__int128 a, __int128 b);
_Float16 fixture_half_scale(_Float16 v);
fixture_u32 fixture_sum_points(const Point2D *pts, unsigned long n);

#endif
