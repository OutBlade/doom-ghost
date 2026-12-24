// Types the newer OPL player expects. SPDX-License-Identifier: GPL-2.0-or-later
#ifndef RACE_COMPAT_H
#define RACE_COMPAT_H
#include <stdlib.h>
#define I_Realloc realloc
#define SDL_SwapBE32(x) ((unsigned int) __builtin_bswap32(x))
#define SDL_SwapBE16(x) ((unsigned short) __builtin_bswap16(x))
#define PACKED_STRUCT(...) struct __VA_ARGS__ __attribute__((packed))
typedef enum { opl_doom1_1_666, opl_doom2_1_666, opl_doom_1_9 } opl_driver_ver_t;
#endif
