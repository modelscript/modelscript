/* SPDX-License-Identifier: AGPL-3.0-or-later */
/**
 * <wctype.h> — ISO C11 Wide Character Classification and Mapping.
 */
#ifndef _MODELSCRIPT_WCTYPE_H
#define _MODELSCRIPT_WCTYPE_H

#include <wchar.h>

typedef unsigned long wctype_t;
typedef const int *wctrans_t;

int iswalnum(wint_t wc);
int iswalpha(wint_t wc);
int iswblank(wint_t wc);
int iswcntrl(wint_t wc);
int iswdigit(wint_t wc);
int iswgraph(wint_t wc);
int iswlower(wint_t wc);
int iswprint(wint_t wc);
int iswpunct(wint_t wc);
int iswspace(wint_t wc);
int iswupper(wint_t wc);
int iswxdigit(wint_t wc);
wint_t towlower(wint_t wc);
wint_t towupper(wint_t wc);

#endif /* _MODELSCRIPT_WCTYPE_H */
