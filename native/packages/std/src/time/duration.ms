// SPDX-License-Identifier: AGPL-3.0-or-later
// Signed nanosecond-resolution `Duration` value struct (`@modelscript/std/time/duration`).
import { Eq, Ord } from "@modelscript/std/core/ops";

const NANOS_PER_MICRO: i64 = 1000 as i64;
const NANOS_PER_MILLI: i64 = 1000000 as i64;
const NANOS_PER_SECOND: i64 = 1000000000 as i64;
const NANOS_PER_MINUTE: i64 = 60000000000 as i64;
const NANOS_PER_HOUR: i64 = 3600000000000 as i64;

export struct Duration implements Eq<Duration>, Ord<Duration> {
  nanos: i64;

  static zero(): Duration {
    return Duration { nanos: 0 as i64 };
  }

  static fromNanos(n: i64): Duration {
    return Duration { nanos: n };
  }

  static fromMicros(u: i64): Duration {
    return Duration { nanos: u * NANOS_PER_MICRO };
  }

  static fromMillis(m: i64): Duration {
    return Duration { nanos: m * NANOS_PER_MILLI };
  }

  static fromSeconds(s: i64): Duration {
    return Duration { nanos: s * NANOS_PER_SECOND };
  }

  static fromMinutes(m: i64): Duration {
    return Duration { nanos: m * NANOS_PER_MINUTE };
  }

  static fromHours(h: i64): Duration {
    return Duration { nanos: h * NANOS_PER_HOUR };
  }

  asNanos(): i64 {
    return this.nanos;
  }

  asMicros(): i64 {
    return this.nanos / NANOS_PER_MICRO;
  }

  asMillis(): i64 {
    return this.nanos / NANOS_PER_MILLI;
  }

  asSeconds(): i64 {
    return this.nanos / NANOS_PER_SECOND;
  }

  asSecondsF64(): f64 {
    return (this.nanos as f64) / 1000000000.0;
  }

  add(other: Duration): Duration {
    return Duration { nanos: this.nanos + other.nanos };
  }

  sub(other: Duration): Duration {
    return Duration { nanos: this.nanos - other.nanos };
  }

  isZero(): bool {
    return this.nanos == (0 as i64);
  }

  isNegative(): bool {
    return this.nanos < (0 as i64);
  }

  abs(): Duration {
    if (this.nanos < (0 as i64)) {
      let pos = (0 as i64) - this.nanos;
      if (pos < (0 as i64)) {
        let maxVal = ((~(0 as u64)) >> (1 as u64)) as i64;
        return Duration { nanos: maxVal };
      }
      return Duration { nanos: pos };
    }
    return Duration { nanos: this.nanos };
  }

  equals(other: Duration): bool {
    return this.nanos == other.nanos;
  }

  compare(other: Duration): i32 {
    if (this.nanos < other.nanos) return -1;
    if (this.nanos > other.nanos) return 1;
    return 0;
  }
}
