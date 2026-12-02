/* SPDX-License-Identifier: AGPL-3.0-or-later */
/**
 * <wchar.h> — ISO C11 Extended Multibyte and Wide Character Utilities.
 */
#ifndef _MODELSCRIPT_WCHAR_H
#define _MODELSCRIPT_WCHAR_H

#include <stddef.h>

typedef unsigned int wint_t;

typedef struct mbstate_t {
  int _count;
  unsigned int _value;
} mbstate_t;

#define WEOF 0xffffffffU

size_t wcslen(const wchar_t *s);
int wcscmp(const wchar_t *s1, const wchar_t *s2);
int wcsncmp(const wchar_t *s1, const wchar_t *s2, size_t n);
wchar_t *wcscpy(wchar_t *dest, const wchar_t *src);
wchar_t *wcsncpy(wchar_t *dest, const wchar_t *src, size_t n);
wchar_t *wcscat(wchar_t *dest, const wchar_t *src);
wchar_t *wcschr(const wchar_t *wcs, wchar_t wc);
wchar_t *wcsstr(const wchar_t *haystack, const wchar_t *needle);

wchar_t *wmemcpy(wchar_t *dest, const wchar_t *src, size_t n);
wchar_t *wmemmove(wchar_t *dest, const wchar_t *src, size_t n);
wchar_t *wmemset(wchar_t *wcs, wchar_t wc, size_t n);
int wmemcmp(const wchar_t *s1, const wchar_t *s2, size_t n);

int swprintf(wchar_t *wcs, size_t maxlen, const wchar_t *format, ...);
int wprintf(const wchar_t *format, ...);

#endif /* _MODELSCRIPT_WCHAR_H */
