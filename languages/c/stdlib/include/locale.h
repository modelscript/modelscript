/* SPDX-License-Identifier: AGPL-3.0-or-later */
/**
 * <locale.h> — ISO C11 Localization.
 */
#ifndef _MODELSCRIPT_LOCALE_H
#define _MODELSCRIPT_LOCALE_H

#include <stddef.h>

struct lconv {
  char *decimal_point;
  char *thousands_sep;
  char *grouping;
  char *int_curr_symbol;
  char *currency_symbol;
  char *mon_decimal_point;
  char *mon_thousands_sep;
  char *mon_grouping;
  char *positive_sign;
  char *negative_sign;
  char frac_digits;
};

#define LC_CTYPE 0
#define LC_NUMERIC 1
#define LC_TIME 2
#define LC_COLLATE 3
#define LC_MONETARY 4
#define LC_ALL 6

char *setlocale(int category, const char *locale);
struct lconv *localeconv(void);

#endif /* _MODELSCRIPT_LOCALE_H */
