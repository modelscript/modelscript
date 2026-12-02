/* SPDX-License-Identifier: AGPL-3.0-or-later */
/**
 * <getopt.h> — POSIX/GNU Command-Line Option Parsing.
 */
#ifndef _MODELSCRIPT_GETOPT_H
#define _MODELSCRIPT_GETOPT_H

extern char *optarg;
extern int optind;
extern int opterr;
extern int optopt;

#define no_argument 0
#define required_argument 1
#define optional_argument 2

struct option {
  const char *name;
  int has_arg;
  int *flag;
  int val;
};

int getopt(int argc, char *const argv[], const char *optstring);
int getopt_long(int argc, char *const argv[], const char *optstring, const struct option *longopts, int *longindex);

#endif /* _MODELSCRIPT_GETOPT_H */
