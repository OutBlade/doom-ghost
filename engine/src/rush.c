//
// Orb Rush: where orbs can be placed and how to get to them, on any level.
//
// Everything here only reads the game. Orbs are not things in the level, so the simulation
// stays the original one and a run can still be replayed from its inputs.
//
// SPDX-License-Identifier: GPL-2.0-or-later
//
#include <stdlib.h>
#include <string.h>
#include <emscripten.h>

#include "doomdef.h"
#include "doomstat.h"
#include "d_items.h"
#include "d_player.h"
#include "p_local.h"
#include "r_local.h"
#include "r_state.h"
#include "race.h"

#define API EMSCRIPTEN_KEEPALIVE
#define CELL 16                 // map units per cell
#define CLEAR 17                // a player is 16 units wide on each side
#define STRAIGHT 5              // cost of one cell, a diagonal costs 7
#define FAR 0x7fffffff

void R_ProjectSprite(mobj_t *thing);

static int gx, gy, gw, gh, cells;
static short *sector_of;
static byte *solid;             // too close to a wall or a pillar
static byte *is_door;
static byte *core;              // cells that can get back to the start of the level
static int *from_here, *to_target;
static int start_cell, target = -1, last_target;
static int gold;

static const int dx[8] = {1, 0, -1, 0, 1, -1, -1, 1};
static const int dy[8] = {0, 1, 0, -1, 1, 1, -1, -1};

static int cell_x(int c) { return gx + (c % gw) * CELL + CELL / 2; }
static int cell_y(int c) { return gy + (c / gw) * CELL + CELL / 2; }
static int cell_at(fixed_t x, fixed_t y) {
    int cx = ((x >> FRACBITS) - gx) / CELL, cy = ((y >> FRACBITS) - gy) / CELL;
    if (cx < 1) cx = 1; if (cy < 1) cy = 1;
    if (cx > gw - 2) cx = gw - 2; if (cy > gh - 2) cy = gh - 2;
    return cy * gw + cx;
}

// Manual doors anybody can open. Doors with a key lock count as walls.
static int free_door(int special) { return special == 1 || special == 31 || special == 117 || special == 118; }
static int locked_door(int s) { return (s >= 26 && s <= 28) || (s >= 32 && s <= 34) || s == 99 || (s >= 133 && s <= 137); }

static void block_line(const line_t *l) {
    int x1 = l->v1->x >> FRACBITS, y1 = l->v1->y >> FRACBITS, x2 = l->v2->x >> FRACBITS, y2 = l->v2->y >> FRACBITS;
    int cx, cy, ax = (x1 < x2 ? x1 : x2) - CLEAR, bx = (x1 > x2 ? x1 : x2) + CLEAR;
    int ay = (y1 < y2 ? y1 : y2) - CLEAR, by = (y1 > y2 ? y1 : y2) + CLEAR;
    int64_t lx = x2 - x1, ly = y2 - y1, len2 = lx * lx + ly * ly;
    if (!len2) return;
    for (cy = (ay - gy) / CELL; cy <= (by - gy) / CELL; cy++)
        for (cx = (ax - gx) / CELL; cx <= (bx - gx) / CELL; cx++) {
            int64_t px, py, t, qx, qy;
            if (cx < 0 || cy < 0 || cx >= gw || cy >= gh) continue;
            px = gx + cx * CELL + CELL / 2 - x1; py = gy + cy * CELL + CELL / 2 - y1;
            t = px * lx + py * ly;
            if (t < 0) t = 0; if (t > len2) t = len2;
            qx = px * len2 - t * lx; qy = py * len2 - t * ly;       // offset to the nearest point, times len2
            qx /= len2; qy /= len2;
            if (qx * qx + qy * qy < CLEAR * CLEAR) solid[cy * gw + cx] = 1;
        }
}

static void find_solid(void) {
    thinker_t *t;
    int i;
    memset(solid, 0, cells);
    for (i = 0; i < numlines; i++) {
        line_t *l = &lines[i];
        fixed_t top, bottom;
        if (!l->backsector || (l->flags & ML_BLOCKING) || locked_door(l->special)) { block_line(l); continue; }
        if (is_door[l->frontsector - sectors] || is_door[l->backsector - sectors]) continue;
        top = l->frontsector->ceilingheight < l->backsector->ceilingheight ? l->frontsector->ceilingheight : l->backsector->ceilingheight;
        bottom = l->frontsector->floorheight > l->backsector->floorheight ? l->frontsector->floorheight : l->backsector->floorheight;
        if (top - bottom < 56 * FRACUNIT) block_line(l);
    }
    // pillars, lamps and barrels
    for (t = thinkercap.next; t != &thinkercap; t = t->next)
        if (t->function.acp1 == (actionf_p1) P_MobjThinker) {
            mobj_t *m = (mobj_t *) t;
            int r = (m->radius >> FRACBITS) + 14, c, x, y;
            if (!(m->flags & MF_SOLID) || (m->flags & MF_COUNTKILL) || m->player) continue;
            c = cell_at(m->x, m->y);
            for (y = -3; y <= 3; y++) for (x = -3; x <= 3; x++) {
                int k = c + y * gw + x, ex, ey;
                if (k < 0 || k >= cells) continue;
                ex = cell_x(k) - (m->x >> FRACBITS); ey = cell_y(k) - (m->y >> FRACBITS);
                if (ex * ex + ey * ey < r * r) solid[k] = 1;
            }
        }
}

// Some doors only open from one side. Looks at the door line next to the player's cell.
static int opens(int cell, const sector_t *door) {
    int i, special = 0;
    int64_t best = (int64_t) 1 << 60;
    if (door->ceilingheight - door->floorheight >= 56 * FRACUNIT || door->specialdata) return 1;
    for (i = 0; i < door->linecount; i++) {
        const line_t *l = door->lines[i];
        int64_t mx, my, d;
        if (!l->backsector || l->frontsector == l->backsector) continue;
        mx = ((l->v1->x >> FRACBITS) + (l->v2->x >> FRACBITS)) / 2 - cell_x(cell);
        my = ((l->v1->y >> FRACBITS) + (l->v2->y >> FRACBITS)) / 2 - cell_y(cell);
        d = mx * mx + my * my;
        if (d < best) { best = d; special = l->backsector == door ? l->special : 0; }
    }
    return free_door(special);
}

static int can_walk(int a, int b) {
    int sa, sb;
    fixed_t top, fa, fb;
    if (solid[b]) return 0;
    sa = sector_of[a]; sb = sector_of[b];
    if (sa == sb) return 1;
    fa = sectors[sa].floorheight; fb = sectors[sb].floorheight;
    if (fb - fa > 24 * FRACUNIT) return 0;
    if (is_door[sb]) return opens(a, &sectors[sb]);
    if (is_door[sa]) return 1;
    top = sectors[sa].ceilingheight < sectors[sb].ceilingheight ? sectors[sa].ceilingheight : sectors[sb].ceilingheight;
    return top - (fa > fb ? fa : fb) >= 56 * FRACUNIT;
}

// Dijkstra with eight buckets, because no step costs more than 7.
// backwards = 0: distance from the start cell to each cell. 1: from each cell to the start cell.
static void spread(int start, int *dist, int backwards) {
    static int *bucket[8], count[8], room[8];
    int i, k, d, empty = 0;
    for (i = 0; i < cells; i++) dist[i] = FAR;
    for (i = 0; i < 8; i++) count[i] = 0;
#define PUSH(cell, cost) do { int b_ = (cost) & 7; \
        if (count[b_] == room[b_]) { room[b_] = room[b_] * 2 + 256; bucket[b_] = realloc(bucket[b_], room[b_] * sizeof(int)); } \
        bucket[b_][count[b_]++] = (cell); } while (0)
    dist[start] = 0;
    PUSH(start, 0);
    for (d = 0; empty < 8; d++) {
        int b = d & 7;
        if (!count[b]) { empty++; continue; }
        empty = 0;
        for (i = 0; i < count[b]; i++) {
            int c = bucket[b][i], x, y;
            if (dist[c] != d) continue;
            x = c % gw; y = c / gw;
            if (x < 1 || y < 1 || x > gw - 2 || y > gh - 2) continue;
            for (k = 0; k < 8; k++) {
                int n = c + dy[k] * gw + dx[k], cost = d + (k < 4 ? STRAIGHT : 7);
                if (cost >= dist[n]) continue;
                if (k > 3 && (solid[c + dx[k]] || solid[c + dy[k] * gw])) continue;
                if (!(backwards ? can_walk(n, c) && !solid[n] : can_walk(c, n))) continue;
                dist[n] = cost;
                PUSH(n, cost);
            }
        }
        count[b] = 0;
    }
}

// Nearest cell a player could stand in. Hugging a wall puts the player into a "solid" one.
static int free_cell(int c) {
    int r, x, y, best = -1, best_d = 1 << 30;
    if (!solid[c]) return c;
    for (r = 1; r < 5 && best < 0; r++)
        for (y = -r; y <= r; y++) for (x = -r; x <= r; x++) {
            int k = c + y * gw + x;
            if (k < 0 || k >= cells || solid[k] || abs(sectors[sector_of[k]].floorheight - sectors[sector_of[c]].floorheight) > 24 * FRACUNIT) continue;
            if (x * x + y * y < best_d) { best_d = x * x + y * y; best = k; }
        }
    return best < 0 ? c : best;
}

static int hurts(int s) {
    int special = sectors[s].special;
    return special == 4 || special == 5 || special == 7 || special == 11 || special == 16;
}

API void rush_level(void) {
    int i, x1 = 32767, y1 = 32767, x2 = -32768, y2 = -32768;
    for (i = 0; i < numvertexes; i++) {
        int x = vertexes[i].x >> FRACBITS, y = vertexes[i].y >> FRACBITS;
        if (x < x1) x1 = x; if (x > x2) x2 = x; if (y < y1) y1 = y; if (y > y2) y2 = y;
    }
    gx = x1 - 2 * CELL; gy = y1 - 2 * CELL;
    gw = (x2 - x1) / CELL + 5; gh = (y2 - y1) / CELL + 5; cells = gw * gh;
    sector_of = realloc(sector_of, cells * sizeof *sector_of);
    solid = realloc(solid, cells); core = realloc(core, cells);
    is_door = realloc(is_door, numsectors);
    from_here = realloc(from_here, cells * sizeof(int)); to_target = realloc(to_target, cells * sizeof(int));
    memset(is_door, 0, numsectors);
    for (i = 0; i < numlines; i++)
        if (lines[i].backsector && free_door(lines[i].special)) is_door[lines[i].backsector - sectors] = 1;
    for (i = 0; i < cells; i++)
        sector_of[i] = R_PointInSubsector(cell_x(i) << FRACBITS, cell_y(i) << FRACBITS)->sector - sectors;
    find_solid();
    start_cell = last_target = free_cell(cell_at(players[0].mo->x, players[0].mo->y));
    spread(start_cell, from_here, 1);
    for (i = 0; i < cells; i++) core[i] = from_here[i] != FAR;
    target = -1;
}

// Places the next orb. Returns the walking distance to it in map units, 0 if there is no place.
// Distances are measured from the last orb, so everybody with the same seed gets the same orbs.
// here = 1 measures from the player, for somebody who fell into a place without a way back.
API int rush_place(unsigned random, int min, int max, int is_gold, int here) {
    int i, pass, count = 0, from = last_target;
    find_solid();
    if (here) from = free_cell(cell_at(players[0].mo->x, players[0].mo->y));
    spread(from, from_here, 0);
    min = min * STRAIGHT / CELL; max = max * STRAIGHT / CELL;
    for (pass = 0; pass < 4 && !count; pass++) {
        if (pass == 1) min /= 3;
        if (pass == 3) min = STRAIGHT * 4;
        for (i = 0; i < cells; i++)
            if (from_here[i] >= min && from_here[i] <= max && (core[i] || pass > 1) && !hurts(sector_of[i])) count++;
        if (count) break;
    }
    if (!count) { target = -1; return 0; }
    random %= count;
    for (i = 0; i < cells; i++)
        if (from_here[i] >= min && from_here[i] <= max && (core[i] || pass > 1) && !hurts(sector_of[i]) && !random--) break;
    target = last_target = i;
    gold = is_gold;
    spread(target, to_target, 1);
    return from_here[target] * CELL / STRAIGHT;
}

API void rush_hide(void) { target = -1; }

static fixed_t target_z(void) { return sectors[sector_of[target]].floorheight; }

// Is the player touching the orb?
API int rush_touch(int radius) {
    mobj_t *m = players[0].mo;
    int64_t x, y;
    if (target < 0) return 0;
    x = (m->x >> FRACBITS) - cell_x(target); y = (m->y >> FRACBITS) - cell_y(target);
    return x * x + y * y <= (int64_t) radius * radius && abs(m->z - target_z()) < 72 * FRACUNIT;
}

// Walking distance from the player to the orb, -1 if there is no way.
API int rush_distance(void) {
    int c;
    if (target < 0) return -1;
    c = free_cell(cell_at(players[0].mo->x, players[0].mo->y));
    return to_target[c] == FAR ? -1 : to_target[c] * CELL / STRAIGHT;
}

static int downhill(int c) {
    int k, best = c;
    for (k = 0; k < 8; k++) {
        int n = c + dy[k] * gw + dx[k];
        if (n < 0 || n >= cells || solid[n]) continue;
        if (k > 3 && (solid[c + dx[k]] || solid[c + dy[k] * gw])) continue;
        if (to_target[n] < to_target[best] && can_walk(c, n)) best = n;
    }
    return best;
}

// Direction from the player to a spot on the route, 1/65536 turns.
API int rush_heading(int ahead) {
    int c, i;
    mobj_t *m = players[0].mo;
    if (target < 0) return 0;
    c = free_cell(cell_at(m->x, m->y));
    if (to_target[c] == FAR) c = target;
    for (i = 0; i < ahead; i++) c = downhill(c);
    return R_PointToAngle2(m->x, m->y, cell_x(c) << FRACBITS, cell_y(c) << FRACBITS) >> 16;
}

API int rush_target_x(void) { return target < 0 ? 0 : cell_x(target); }
API int rush_target_y(void) { return target < 0 ? 0 : cell_y(target); }

static void draw_at(int c, fixed_t z, int sprite, int frame, int slot, int solid_orb) {
    vissprite_t *before = vissprite_p;
    mobj_t m;
    memset(&m, 0, sizeof m);
    m.x = cell_x(c) << FRACBITS; m.y = cell_y(c) << FRACBITS; m.z = z;
    m.sprite = sprite; m.frame = frame;
    m.flags = (solid_orb ? 0 : GHOST_FLAG) | (slot << MF_TRANSSHIFT);
    R_ProjectSprite(&m);
    if (vissprite_p != before) vissprite_p[-1].colormap = colormaps;
}

void rush_draw(void) {
    int c, i;
    if (target < 0) return;
    c = free_cell(cell_at(players[0].mo->x, players[0].mo->y));
    if (to_target[c] != FAR)
        for (i = 1; i < 90 && c != target; i++) {
            c = downhill(c);
            // the dots run towards the orb
            if (i > 4 && (i + 600 - (leveltime / 3) % 6) % 6 == 0)
                draw_at(c, sectors[sector_of[c]].floorheight + 10 * FRACUNIT, SPR_BAL1, (leveltime >> 2) & 1, 1, 0);
        }
    draw_at(target, target_z() + 12 * FRACUNIT + finesine[(leveltime * 200) & FINEMASK] * 6, SPR_SOUL, (leveltime / 6) & 3, gold ? 1 : 0, 1);
}

// ------------------------------------------------------------------ what the player takes along

static player_t kept;
static int kept_health;

API void rush_keep(void) { kept = players[0]; kept_health = players[0].health; }

API void rush_restore(void) {
    player_t *p = &players[0];
    memcpy(p->weaponowned, kept.weaponowned, sizeof p->weaponowned);
    memcpy(p->ammo, kept.ammo, sizeof p->ammo);
    memcpy(p->maxammo, kept.maxammo, sizeof p->maxammo);
    p->backpack = kept.backpack;
    p->armorpoints = kept.armorpoints; p->armortype = kept.armortype;
    p->health = p->mo->health = kept_health < 1 ? 1 : kept_health;
    p->pendingweapon = kept.pendingweapon != wp_nochange ? kept.pendingweapon : kept.readyweapon;
}

static void arm(int weapon, int ammo, int amount) {
    player_t *p = &players[0];
    p->weaponowned[weapon] = true;
    p->pendingweapon = weapon;
    if (ammo != am_noammo && (p->ammo[ammo] += amount) > p->maxammo[ammo]) p->ammo[ammo] = p->maxammo[ammo];
}

API void rush_give(int what, int amount) {
    player_t *p = &players[0];
    int i;
    switch (what) {
        case 0: p->health += amount; if (p->health > 200) p->health = 200; p->mo->health = p->health; break;
        case 1: p->armortype = 2; p->armorpoints += amount; if (p->armorpoints > 200) p->armorpoints = 200; break;
        case 2: arm(wp_shotgun, am_shell, amount); break;
        case 3: arm(wp_chaingun, am_clip, amount); break;
        case 4: arm(wp_missile, am_misl, amount); break;
        case 5: arm(wp_chainsaw, am_noammo, 0); break;
        case 6:
            for (i = 0; i < NUMAMMO; i++) {
                if (!p->backpack) p->maxammo[i] *= 2;
                p->ammo[i] = i == am_cell ? 0 : p->maxammo[i] / 2 > p->ammo[i] ? p->maxammo[i] / 2 : p->ammo[i];
            }
            p->backpack = true;
            break;
    }
}

// Direction to the nearest living monster in sight, -1 if there is none. Only the test bot asks.
API int rush_enemy(int reach) {
    mobj_t *me = players[0].mo, *found = NULL;
    fixed_t best = reach * FRACUNIT;
    thinker_t *t;
    for (t = thinkercap.next; t != &thinkercap; t = t->next)
        if (t->function.acp1 == (actionf_p1) P_MobjThinker) {
            mobj_t *m = (mobj_t *) t;
            fixed_t d;
            if (!(m->flags & MF_COUNTKILL) || m->health <= 0) continue;
            d = P_AproxDistance(m->x - me->x, m->y - me->y);
            if (d < best && P_CheckSight(me, m)) { best = d; found = m; }
        }
    return found ? (int) (R_PointToAngle2(me->x, me->y, found->x, found->y) >> 16) : -1;
}
