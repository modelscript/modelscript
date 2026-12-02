/* SPDX-License-Identifier: AGPL-3.0-or-later */
/**
 * <float.h> — ISO C11 Freestanding Characteristics of Floating Types (IEEE 754).
 */
#ifndef _MODELSCRIPT_FLOAT_H
#define _MODELSCRIPT_FLOAT_H

#define FLT_RADIX 2
#define FLT_ROUNDS 1
#define FLT_EVAL_METHOD 0

#define FLT_MANT_DIG 24
#define DBL_MANT_DIG 53
#define LDBL_MANT_DIG 64

#define FLT_DIG 6
#define DBL_DIG 15
#define LDBL_DIG 18

#define FLT_DECIMAL_DIG 9
#define DBL_DECIMAL_DIG 17
#define DECIMAL_DIG 21

#define FLT_MIN_EXP (-125)
#define DBL_MIN_EXP (-1021)
#define FLT_MAX_EXP 128
#define DBL_MAX_EXP 1024

#define FLT_MIN_10_EXP (-37)
#define DBL_MIN_10_EXP (-307)
#define FLT_MAX_10_EXP 38
#define DBL_MAX_10_EXP 308

#define FLT_EPSILON 1.1920928955078125e-07F
#define DBL_EPSILON 2.2204460492503131e-16

#define FLT_MIN 1.1754943508222875e-38F
#define FLT_MAX 3.4028234663852886e+38F
#define DBL_MIN 2.2250738585072014e-308
#define DBL_MAX 1.7976931348623157e+308

#endif /* _MODELSCRIPT_FLOAT_H */
