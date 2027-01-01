// SPDX-License-Identifier: AGPL-3.0-or-later
#pragma once

#include <cmath>
#include <cstdint>

namespace demo {

template <typename T>
struct Vec3 {
  T x;
  T y;
  T z;

  Vec3() : x(0), y(0), z(0) {}
  Vec3(T x_, T y_, T z_) : x(x_), y(y_), z(z_) {}

  T dot(const Vec3& other) const {
    return x * other.x + y * other.y + z * other.z;
  }

  T lengthSq() const {
    return dot(*this);
  }

  Vec3 scaled(T factor) const {
    return Vec3(x * factor, y * factor, z * factor);
  }

  static Vec3 origin() {
    return Vec3(0, 0, 0);
  }
};

using Vec3d = Vec3<double>;
template struct Vec3<double>;

inline int32_t add(int32_t a, int32_t b) {
  return a + b;
}

inline double add(double a, double b) {
  return a + b;
}

inline double vecDot(const Vec3d& a, const Vec3d& b) {
  return a.dot(b);
}

class Counter {
private:
  int32_t value_;

public:
  explicit Counter(int32_t start) : value_(start) {}

  void inc(int32_t delta) {
    value_ += delta;
  }

  int32_t get() const {
    return value_;
  }

  void reset() {
    value_ = 0;
  }
};

} // namespace demo
