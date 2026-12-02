/* SPDX-License-Identifier: AGPL-3.0-or-later */
/**
 * <math.h> — ISO C11 Mathematical Functions and Constants.
 */
#ifndef _MODELSCRIPT_MATH_H
#define _MODELSCRIPT_MATH_H

#define M_E 2.71828182845904523536
#define M_LN2 0.69314718055994530942
#define M_LN10 2.30258509299404568402
#define M_PI 3.14159265358979323846
#define M_PI_2 1.57079632679489661923
#define M_PI_4 0.78539816339744830962
#define M_SQRT2 1.41421356237309504880

#define HUGE_VAL 1.0e308
#define INFINITY (1.0F / 0.0F)
#define NAN (0.0F / 0.0F)

double sin(double x);
float sinf(float x);
double cos(double x);
float cosf(float x);
double tan(double x);
float tanf(float x);
double asin(double x);
float asinf(float x);
double acos(double x);
float acosf(float x);
double atan(double x);
float atanf(float x);
double atan2(double y, double x);
float atan2f(float y, float x);

double sinh(double x);
float sinhf(float x);
double cosh(double x);
float coshf(float x);
double tanh(double x);
float tanhf(float x);
double asinh(double x);
double acosh(double x);
double atanh(double x);

double exp(double x);
float expf(float x);
double exp2(double x);
float exp2f(float x);
double expm1(double x);
double log(double x);
float logf(float x);
double log10(double x);
float log10f(float x);
double log2(double x);
float log2f(float x);
double log1p(double x);

double pow(double x, double y);
float powf(float x, float y);
double sqrt(double x);
float sqrtf(float x);
double cbrt(double x);
float cbrtf(float x);
double hypot(double x, double y);
float hypotf(float x, float y);

double fabs(double x);
float fabsf(float x);
double fmod(double x, double y);
float fmodf(float x, float y);
double remainder(double x, double y);
double fma(double x, double y, double z);
float fmaf(float x, float y, float z);
double fmin(double x, double y);
float fminf(float x, float y);
double fmax(double x, double y);
float fmaxf(float x, float y);
double fdim(double x, double y);

double floor(double x);
float floorf(float x);
double ceil(double x);
float ceilf(float x);
double trunc(double x);
float truncf(float x);
double round(double x);
float roundf(float x);
long lround(double x);
double rint(double x);

double copysign(double x, double y);
double ldexp(double x, int exp);
double frexp(double x, int *exp);

int isnan(double x);
int isinf(double x);
int isfinite(double x);
int signbit(double x);

#endif /* _MODELSCRIPT_MATH_H */
