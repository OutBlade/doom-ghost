// Hooks the race layer adds to the engine. SPDX-License-Identifier: GPL-2.0-or-later
#ifndef RACE_H
#define RACE_H
#include "d_player.h"
#include "p_mobj.h"

#define GHOST_FLAG 0x40000000

extern int race_tic;
extern int race_palette;
extern int race_chase;          // camera flies behind a ghost, no weapon in view
extern int race_uses;           // doors and switches the player has pressed
void race_mobj_position(const mobj_t *m, fixed_t *x, fixed_t *y, fixed_t *z);
void race_setup_view(player_t *player);
void race_project_ghosts(void);
void race_draw_ghost_column(void);
void rush_draw(void);
#endif
