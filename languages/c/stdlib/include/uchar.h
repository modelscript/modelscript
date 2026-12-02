/* SPDX-License-Identifier: AGPL-3.0-or-later */
/**
 * <uchar.h> — ISO C11 Unicode Utilities.
 */
#ifndef _MODELSCRIPT_UCHAR_H
#define _MODELSCRIPT_UCHAR_H

#include <stddef.h>
#include <stdint.h>
#include <wchar.h>

typedef uint16_t char16_t;
typedef uint32_t char32_t;

size_t mbrtoc16(char16_t *pc16, const char *s, size_t n, mbstate_t *ps);
size_t c16rtomb(char *s, char16_t c16, mbstate_t *ps);
size_t mbrtoc32(char32_t *pc32, const char *s, size_t n, mbstate_t *ps);
size_t c32rtomb(char *s, char32_t c32, mbstate_t *ps);

#endif /* _MODELSCRIPT_UCHAR_H */
