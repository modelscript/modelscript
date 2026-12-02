/* SPDX-License-Identifier: AGPL-3.0-or-later */
/**
 * <inttypes.h> — ISO C11 Format Conversion of Integer Types.
 */
#ifndef _MODELSCRIPT_INTTYPES_H
#define _MODELSCRIPT_INTTYPES_H

#include <stdint.h>

typedef struct imaxdiv_t {
  intmax_t quot;
  intmax_t rem;
} imaxdiv_t;

intmax_t imaxabs(intmax_t j);
imaxdiv_t imaxdiv(intmax_t numer, intmax_t denom);
intmax_t strtoimax(const char *nptr, char **endptr, int base);
uintmax_t strtoumax(const char *nptr, char **endptr, int base);

#define PRId32 "d"
#define PRIu32 "u"
#define PRIx32 "x"
#define PRId64 "lld"
#define PRIu64 "llu"
#define PRIx64 "llx"

#endif /* _MODELSCRIPT_INTTYPES_H */
