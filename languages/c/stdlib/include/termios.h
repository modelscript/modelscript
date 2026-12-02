/* SPDX-License-Identifier: AGPL-3.0-or-later */
/**
 * <termios.h> — POSIX.1-2017 General Terminal Interface.
 */
#ifndef _MODELSCRIPT_TERMIOS_H
#define _MODELSCRIPT_TERMIOS_H

typedef unsigned int tcflag_t;
typedef unsigned char cc_t;
typedef unsigned int speed_t;

#define NCCS 32

struct termios {
  tcflag_t c_iflag;
  tcflag_t c_oflag;
  tcflag_t c_cflag;
  tcflag_t c_lflag;
  cc_t c_cc[NCCS];
};

#define TCSANOW 0
#define TCSADRAIN 1
#define TCSAFLUSH 2

#define B9600 13
#define B19200 14
#define B38400 15
#define B57600 4097
#define B115200 4098

int tcgetattr(int fd, struct termios *termios_p);
int tcsetattr(int fd, int optional_actions, const struct termios *termios_p);
speed_t cfgetispeed(const struct termios *termios_p);
speed_t cfgetospeed(const struct termios *termios_p);
int cfsetispeed(struct termios *termios_p, speed_t speed);
int cfsetospeed(struct termios *termios_p, speed_t speed);

#endif /* _MODELSCRIPT_TERMIOS_H */
