/* SPDX-License-Identifier: AGPL-3.0-or-later */
/**
 * <complex.h> — ISO C11 Complex Arithmetic.
 */
#ifndef _MODELSCRIPT_COMPLEX_H
#define _MODELSCRIPT_COMPLEX_H

#define complex _Complex
#define _Complex_I 1.0F
#define I _Complex_I

double creal(_Complex z);
float crealf(_Complex z);
double cimag(_Complex z);
float cimagf(_Complex z);
double cabs(_Complex z);
float cabsf(_Complex z);
double carg(_Complex z);
float cargf(_Complex z);
_Complex conj(_Complex z);
_Complex conjf(_Complex z);
_Complex cproj(_Complex z);
_Complex csqrt(_Complex z);
_Complex csqrtf(_Complex z);
_Complex cexp(_Complex z);
_Complex cexpf(_Complex z);
_Complex clog(_Complex z);
_Complex clogf(_Complex z);
_Complex csin(_Complex z);
_Complex csinf(_Complex z);
_Complex ccos(_Complex z);
_Complex ccosf(_Complex z);
_Complex ctan(_Complex z);
_Complex ctanf(_Complex z);
_Complex cpow(_Complex base, _Complex exp);
_Complex cpowf(_Complex base, _Complex exp);

#endif /* _MODELSCRIPT_COMPLEX_H */
