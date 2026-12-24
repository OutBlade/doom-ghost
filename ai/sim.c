//
// Speedrun learner for the native (PC) build.
//
// Runs Doom's own game logic headless and learns an input sequence that reaches the exit
// as fast as possible, then writes it as a vanilla v1.9 demo (.lmp) that plays back
// identically in any vanilla-compatible Doom, including RP2350 Doom.
//
//   chocolate-doom -iwad doom1.wad -sim out.lmp [-simmap 1] [-simskill 3] [-simpop 160] ...
//
// How it learns:
//  * route model: the map is rasterised into 16 unit cells with Doom's movement rules (24 unit
//    steps, 56 unit headroom, walls block, doors pass); Dijkstra gives every cell its walking
//    distance to the exit switch.
//  * policy search: model predictive control with the cross-entropy method. From the current
//    state it samples input plans (turn, strafe, use per 4 tic segment), simulates each one in a
//    fork()ed copy of the game (copy-on-write snapshot, run on all cores), refits the sampling
//    distribution to the best plans, and commits the first ticks of the winner.
//  * inputs stay demo legal: forward 50, strafe +-50 ("SR50"), turns in multiples of 256.
//
// SPDX-License-Identifier: GPL-2.0-or-later
//
#if !DOOM_TINY && !PICO_SDK

#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
#include <sys/mman.h>
#include <sys/wait.h>
#include <time.h>
#include <stddef.h>

#include "doomdef.h"
#include "doomstat.h"
#include "d_event.h"
#include "d_player.h"
#include "g_game.h"
#include "m_argv.h"
#include "p_local.h"
#include "r_main.h"
#include "r_state.h"
#include "i_system.h"
#include "d_main.h"



#define CELL 16
#define SEG 4                   // tics per plan segment
#define MAX_SEGS 64
#define MAX_TICS (35 * 600)
#define INF 1e30f

// ---------------------------------------------------------------- route model
static int gx0, gy0, gw, gh;
static float *dist;             // walking distance to the exit, per cell
static short *cell_sector;

static int sector_index_at(int x, int y) {
    subsector_t *ss = R_PointInSubsector(x << FRACBITS, y << FRACBITS);
    return ss->sector - sectors;
}

static int is_door_sector[4096];

static int segs_cross(double ax, double ay, double bx, double by,
                      double cx, double cy, double dx, double dy) {
    double d1 = (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
    double d2 = (bx - ax) * (dy - ay) - (by - ay) * (dx - ax);
    double d3 = (dx - cx) * (ay - cy) - (dy - cy) * (ax - cx);
    double d4 = (dx - cx) * (by - cy) - (dy - cy) * (bx - cx);
    return ((d1 > 0) != (d2 > 0)) && ((d3 > 0) != (d4 > 0));
}

// can the player walk from the centre of cell a to the centre of cell b?
static int can_move(int a, int b) {
    int sa = cell_sector[a], sb = cell_sector[b];
    if (sa < 0 || sb < 0) return 0;
    sector_t *A = &sectors[sa], *B = &sectors[sb];
    fixed_t fa = sector_floorheight(A), fb = sector_floorheight(B);
    fixed_t top = MIN(sector_ceilingheight(A), sector_ceilingheight(B));
    int door = is_door_sector[sa] || is_door_sector[sb];
    if (!door) {
        if (fb - fa > 24 * FRACUNIT) return 0;
        if (top - MAX(fa, fb) < 56 * FRACUNIT) return 0;
    }
    double ax = gx0 + (a % gw) * CELL + CELL / 2, ay = gy0 + (a / gw) * CELL + CELL / 2;
    double bx = gx0 + (b % gw) * CELL + CELL / 2, by = gy0 + (b / gw) * CELL + CELL / 2;
    for (int i = 0; i < numlines; i++) {
        line_t *l = &lines[i];
        int blocking = line_onesided(l) || (line_flags(l) & ML_BLOCKING);
        if (!blocking) continue;
        double x1 = vertex_x(line_v1(l)) / 65536.0, y1 = vertex_y(line_v1(l)) / 65536.0;
        double x2 = vertex_x(line_v2(l)) / 65536.0, y2 = vertex_y(line_v2(l)) / 65536.0;
        if (MAX(x1, x2) < MIN(ax, bx) || MIN(x1, x2) > MAX(ax, bx) ||
            MAX(y1, y2) < MIN(ay, by) || MIN(y1, y2) > MAX(ay, by)) continue;
        if (segs_cross(ax, ay, bx, by, x1, y1, x2, y2)) return 0;
    }
    return 1;
}

typedef struct { float d; int c; } hnode_t;

static void heap_push(hnode_t *h, int *n, float d, int c) {
    int i = (*n)++;
    while (i > 0) {
        int p = (i - 1) / 2;
        if (h[p].d <= d) break;
        h[i] = h[p]; i = p;
    }
    h[i].d = d; h[i].c = c;
}

static hnode_t heap_pop(hnode_t *h, int *n) {
    hnode_t top = h[0], last = h[--(*n)];
    int i = 0;
    for (;;) {
        int l = 2 * i + 1, r = l + 1, m = i;
        float md = last.d;
        if (l < *n && h[l].d < md) { m = l; md = h[l].d; }
        if (r < *n && h[r].d < md) { m = r; }
        if (m == i) break;
        h[i] = h[m]; i = m;
    }
    if (*n) h[i] = last;
    return top;
}

static void build_route(void) {
    int minx = 1 << 30, miny = 1 << 30, maxx = -(1 << 30), maxy = -(1 << 30);
    for (int i = 0; i < numvertexes; i++) {
        int x = vertex_x(&vertexes[i]) >> FRACBITS, y = vertex_y(&vertexes[i]) >> FRACBITS;
        minx = MIN(minx, x); maxx = MAX(maxx, x); miny = MIN(miny, y); maxy = MAX(maxy, y);
    }
    gx0 = minx; gy0 = miny;
    gw = (maxx - minx) / CELL + 1; gh = (maxy - miny) / CELL + 1;
    int n = gw * gh;
    dist = malloc(n * sizeof(float));
    cell_sector = malloc(n * sizeof(short));

    // door sectors: sectors behind a door linedef (manual doors) or closed ones (ceiling = floor)
    for (int i = 0; i < numlines; i++) {
        line_t *l = &lines[i];
        int sp = line_special(l);
        int door = (sp >= 1 && sp <= 4) || (sp >= 26 && sp <= 34) || sp == 117 || sp == 118 ||
                   sp == 46 || sp == 61 || sp == 63 || sp == 103 || sp == 86 || sp == 90;
        sector_t *bs = line_backsector(l);
        if (door && bs) is_door_sector[bs - sectors] = 1;
    }
    for (int s = 0; s < numsectors; s++)
        if (sector_ceilingheight(&sectors[s]) <= sector_floorheight(&sectors[s])) is_door_sector[s] = 1;

    for (int c = 0; c < n; c++) {
        int x = gx0 + (c % gw) * CELL + CELL / 2, y = gy0 + (c / gw) * CELL + CELL / 2;
        int s = sector_index_at(x, y);
        // R_PointInSubsector always answers; outside the map it gives an arbitrary sector, so
        // only keep cells whose sector actually has room (or is a door)
        sector_t *S = &sectors[s];
        int room = sector_ceilingheight(S) - sector_floorheight(S) >= 56 * FRACUNIT || is_door_sector[s];
        cell_sector[c] = room ? s : -1;
        dist[c] = INF;
    }

    // goal: cells near an exit line
    hnode_t *heap = malloc(sizeof(hnode_t) * n * 9 + 64); int hn = 0;
    char *done = calloc(n, 1);
    for (int i = 0; i < numlines; i++) {
        line_t *l = &lines[i];
        int sp = line_special(l);
        if (sp != 11 && sp != 52 && sp != 51 && sp != 124) continue;
        double x1 = vertex_x(line_v1(l)) / 65536.0, y1 = vertex_y(line_v1(l)) / 65536.0;
        double x2 = vertex_x(line_v2(l)) / 65536.0, y2 = vertex_y(line_v2(l)) / 65536.0;
        if (sp == 51 || sp == 124) continue;            // ignore secret exits
        for (int c = 0; c < n; c++) {
            if (cell_sector[c] < 0) continue;
            double px = gx0 + (c % gw) * CELL + CELL / 2, py = gy0 + (c / gw) * CELL + CELL / 2;
            double vx = x2 - x1, vy = y2 - y1, t = ((px - x1) * vx + (py - y1) * vy) / (vx * vx + vy * vy);
            t = t < 0 ? 0 : t > 1 ? 1 : t;
            double ex = x1 + t * vx - px, ey = y1 + t * vy - py;
            double d = sqrt(ex * ex + ey * ey);
            if (d < 40) dist[c] = 0;
        }
        printf("sim: exit line %d (special %d) at (%.0f,%.0f)-(%.0f,%.0f)\n", i, sp, x1, y1, x2, y2);
    }
    // Dijkstra on the reverse graph (binary heap with lazy deletion)
    for (int c = 0; c < n; c++) if (dist[c] == 0) heap_push(heap, &hn, 0, c);
    while (hn) {
        hnode_t top = heap_pop(heap, &hn);
        int c = top.c;
        if (done[c]) continue;
        done[c] = 1;
        int cx = c % gw, cy = c / gw;
        for (int dy = -1; dy <= 1; dy++) for (int dx = -1; dx <= 1; dx++) {
            if (!dx && !dy) continue;
            int nx = cx + dx, ny = cy + dy;
            if (nx < 0 || ny < 0 || nx >= gw || ny >= gh) continue;
            int m = ny * gw + nx;
            if (done[m] || cell_sector[m] < 0) continue;
            float step = (dx && dy) ? CELL * 1.41421f : CELL;
            if (is_door_sector[cell_sector[m]] || is_door_sector[cell_sector[c]]) step *= 1.5f;
            if (dist[c] + step < dist[m] && can_move(m, c)) {
                dist[m] = dist[c] + step;
                heap_push(heap, &hn, dist[m], m);
            }
        }
    }
    free(heap); free(done);
    int reach = 0;
    for (int c = 0; c < n; c++) reach += dist[c] < INF;
    printf("sim: route grid %dx%d cells, %d reachable\n", gw, gh, reach);
}

static float dist_at(fixed_t fx, fixed_t fy) {
    double x = fx / 65536.0, y = fy / 65536.0;
    int cx = (int)((x - gx0) / CELL), cy = (int)((y - gy0) / CELL);
    float best = INF;
    for (int dy = -1; dy <= 1; dy++) for (int dx = -1; dx <= 1; dx++) {
        int nx = cx + dx, ny = cy + dy;
        if (nx < 0 || ny < 0 || nx >= gw || ny >= gh) continue;
        int c = ny * gw + nx;
        if (dist[c] >= INF) continue;
        double ccx = gx0 + nx * CELL + CELL / 2, ccy = gy0 + ny * CELL + CELL / 2;
        float d = dist[c] + (float)sqrt((x - ccx) * (x - ccx) + (y - ccy) * (y - ccy));
        if (d < best) best = d;
    }
    return best;
}

// ---------------------------------------------------------------- game stepping
typedef struct { signed char fwd, side; short turn; byte buttons; } step_t;

static ticcmd_t cmd_slot[MAXPLAYERS];
static int skill_arg = sk_hard, map_arg = 1;

static void game_start(void) {
    netcmds = cmd_slot;
    G_InitNew(skill_arg, 1, map_arg);
}

// returns 1 if the level was exited on this tic
static int game_tic(const step_t *s) {
    memset(cmd_slot, 0, sizeof(cmd_slot));
    cmd_slot[0].forwardmove = s->fwd;
    cmd_slot[0].sidemove = s->side;
    cmd_slot[0].angleturn = s->turn;
    cmd_slot[0].buttons = s->buttons;
    G_Ticker();
    gametic++;
    return gameaction == ga_completed;
}

// ---------------------------------------------------------------- plans
// A plan does not store raw inputs: per 4 tic segment it holds a few knobs for a steering
// controller that follows the route (heading offset, strafe side, lookahead). The controller
// turns these into demo legal ticcmds from the live game state every tic.
#define MAX_POLICY (MAX_TICS / SEG)
typedef struct { float off[MAX_POLICY]; signed char side[MAX_POLICY]; float look[MAX_POLICY]; signed char noaim[MAX_POLICY]; signed char back[MAX_POLICY]; } plan_t;
#define PLAN_V1_SIZE (offsetof(plan_t, noaim))

// a point on the route `look` cells ahead, following the distance field downhill
static void route_target(fixed_t fx, fixed_t fy, int look, double *tx, double *ty) {
    double x = fx / 65536.0, y = fy / 65536.0;
    int cx = (int)((x - gx0) / CELL), cy = (int)((y - gy0) / CELL);
    if (cx < 0) cx = 0; if (cy < 0) cy = 0; if (cx >= gw) cx = gw - 1; if (cy >= gh) cy = gh - 1;
    int c = cy * gw + cx;
    if (dist[c] >= INF) {               // standing in an unmapped cell: start from the best neighbour
        float b = INF;
        for (int dy = -2; dy <= 2; dy++) for (int dx = -2; dx <= 2; dx++) {
            int nx = cx + dx, ny = cy + dy;
            if (nx < 0 || ny < 0 || nx >= gw || ny >= gh) continue;
            if (dist[ny * gw + nx] < b) { b = dist[ny * gw + nx]; c = ny * gw + nx; }
        }
    }
    for (int k = 0; k < look && dist[c] > 0; k++) {
        int bx = c % gw, by = c / gw, best = c;
        for (int dy = -1; dy <= 1; dy++) for (int dx = -1; dx <= 1; dx++) {
            int nx = bx + dx, ny = by + dy;
            if (nx < 0 || ny < 0 || nx >= gw || ny >= gh) continue;
            int m = ny * gw + nx;
            if (dist[m] < dist[best]) best = m;
        }
        if (best == c) break;
        c = best;
    }
    *tx = gx0 + (c % gw) * CELL + CELL / 2;
    *ty = gy0 + (c / gw) * CELL + CELL / 2;
}

// use reflex: closed doors and the exit switch within reach get looked at straight on, so the
// use ray (64 units along the facing direction) hits them
static int is_use_target(line_t *l) {
    int sp = line_special(l);
    if (sp == 11) return 1;                                     // exit switch
    int door = (sp >= 1 && sp <= 4) || (sp >= 26 && sp <= 34) || sp == 117 || sp == 118;
    if (!door) return 0;
    sector_t *bs = line_backsector(l);
    // only fully closed doors: using a door that is already opening sends it back down
    return bs && sector_ceilingheight(bs) <= sector_floorheight(bs);
}

static int use_aim(fixed_t fx, fixed_t fy, double *aim, double *range) {
    double px = fx / 65536.0, py = fy / 65536.0, best = 72;
    int found = 0;
    for (int i = 0; i < numlines; i++) {
        line_t *l = &lines[i];
        if (!line_special(l) || !is_use_target(l)) continue;
        double x1 = vertex_x(line_v1(l)) / 65536.0, y1 = vertex_y(line_v1(l)) / 65536.0;
        double x2 = vertex_x(line_v2(l)) / 65536.0, y2 = vertex_y(line_v2(l)) / 65536.0;
        double vx = x2 - x1, vy = y2 - y1, t = ((px - x1) * vx + (py - y1) * vy) / (vx * vx + vy * vy);
        t = t < 0.1 ? 0.1 : t > 0.9 ? 0.9 : t;                  // aim inside the line, not at its ends
        double cx = x1 + t * vx, cy = y1 + t * vy, d = hypot(cx - px, cy - py);
        if (d < best) { best = d; *aim = atan2(cy - py, cx - px); found = 1; }
        *range = best;
    }
    return found;
}

static int use_ray_hits(double px, double py, double ang) {
    double ex = px + 64 * cos(ang), ey = py + 64 * sin(ang);
    for (int i = 0; i < numlines; i++) {
        line_t *l = &lines[i];
        if (!line_special(l) || !is_use_target(l)) continue;
        double x1 = vertex_x(line_v1(l)) / 65536.0, y1 = vertex_y(line_v1(l)) / 65536.0;
        double x2 = vertex_x(line_v2(l)) / 65536.0, y2 = vertex_y(line_v2(l)) / 65536.0;
        if (segs_cross(px, py, ex, ey, x1, y1, x2, y2)) return 1;
    }
    return 0;
}

static void route_target_back(fixed_t fx, fixed_t fy, int look, double *tx, double *ty) {
    double x = fx / 65536.0, y = fy / 65536.0;
    int cx = (int)((x - gx0) / CELL), cy = (int)((y - gy0) / CELL);
    if (cx < 0) cx = 0; if (cy < 0) cy = 0; if (cx >= gw) cx = gw - 1; if (cy >= gh) cy = gh - 1;
    int c = cy * gw + cx;
    for (int k = 0; k < look; k++) {
        int bx = c % gw, by = c / gw, best = c;
        for (int dy = -1; dy <= 1; dy++) for (int dx = -1; dx <= 1; dx++) {
            int nx = bx + dx, ny = by + dy;
            if (nx < 0 || ny < 0 || nx >= gw || ny >= gh) continue;
            int m = ny * gw + nx;
            if (dist[m] < INF && dist[m] > dist[best]) best = m;
        }
        if (best == c) break;
        c = best;
    }
    *tx = gx0 + (c % gw) * CELL + CELL / 2;
    *ty = gy0 + (c / gw) * CELL + CELL / 2;
}

static void plan_step(const plan_t *p, int seg, int tic_abs, step_t *out) {
    player_t *pl = &players[consoleplayer];
    out->fwd = 50;
    out->side = (signed char)(p->side[seg] * 50);
    out->buttons = 0;
    out->turn = 0;
    if (!pl->mo) return;
    double tx, ty;
    // back-off segments run the route the other way: gives an opening door time while the
    // player builds speed to charge through it the moment it is high enough
    if (p->back[seg]) route_target_back(pl->mo->xy.x, pl->mo->xy.y, (int)p->look[seg], &tx, &ty);
    else route_target(pl->mo->xy.x, pl->mo->xy.y, (int)p->look[seg], &tx, &ty);
    double move = atan2(ty - pl->mo->xy.y / 65536.0, tx - pl->mo->xy.x / 65536.0);
    // strafing right (side > 0) moves 45 degrees right of the facing direction
    double face = move + p->side[seg] * (M_PI / 4) + p->off[seg] * (M_PI / 180);
    double aim;
    double range = 1e9;
    if (!p->noaim[seg] && !p->back[seg] && use_aim(pl->mo->xy.x, pl->mo->xy.y, &aim, &range)) {
        face = aim;
        out->side = 0;
        // press use once the view is turned onto the target (released on odd tics so it registers)
        double dd = aim - mobj_full(pl->mo)->angle * (2 * M_PI / 4294967296.0);
        while (dd > M_PI) dd -= 2 * M_PI;
        while (dd < -M_PI) dd += 2 * M_PI;
        if (fabs(dd) < 0.5 && range <= 64 && !pl->usedown) out->buttons = BT_USE;
    }
    double cur = mobj_full(pl->mo)->angle * (2 * M_PI / 4294967296.0);
    double d = face - cur;
    while (d > M_PI) d -= 2 * M_PI;
    while (d < -M_PI) d += 2 * M_PI;
    int units = (int)lround(d / (2 * M_PI) * 256.0);      // angleturn in steps of 256
    if (units > 127) units = 127; if (units < -127) units = -127;
    out->turn = (short)(units * 256);
    // press use as soon as the use ray of this tic (new angle, next position) crosses a closed
    // door or the exit switch: no need to stop strafing in front of it
    if (!pl->usedown && !out->buttons) {
        double na = cur + units * (2 * M_PI / 256.0);
        double nx = (pl->mo->xy.x + mobj_full(pl->mo)->momx) / 65536.0;
        double ny = (pl->mo->xy.y + mobj_full(pl->mo)->momy) / 65536.0;
        if (use_ray_hits(nx, ny, na)) out->buttons = BT_USE;
    }
}

// lower is better: exit tic, else remaining distance as tics at full speed
static double score_state(int exited_at, int tic_abs) {
    player_t *pl = &players[consoleplayer];
    if (exited_at >= 0) return -1e6 + exited_at;
    if (pl->playerstate == PST_DEAD || !pl->mo) return 1e9;
    float d = dist_at(pl->mo->xy.x, pl->mo->xy.y);
    if (d >= INF) d = 1e6;
    // full speed straferunning covers ~ 16.7 units per tic
    return tic_abs + d / 16.7 - pl->health * 0.002;
}

static double rnd_uniform(void) { return (rand() + 0.5) / ((double)RAND_MAX + 1.0); }
static double rnd_normal(void) {
    double u = rnd_uniform(), v = rnd_uniform();
    return sqrt(-2 * log(u)) * cos(6.283185307 * v);
}

// ---------------------------------------------------------------- policy polishing
// Global improvement of a finished run: mutate the whole policy (a few segments at a time),
// replay the full run from the start in forked copies on all cores, keep what exits no later.
static int rollout(const plan_t *pol, int npol, step_t *rec, int *nrec) {
    int limit = (npol + 40) * SEG;
    for (int t = 0; t < limit; t++) {
        int seg = t / SEG;
        if (seg >= npol) seg = npol - 1;
        step_t st;
        plan_step(pol, seg, t, &st);
        if (rec) rec[t] = st;
        if (game_tic(&st)) { if (nrec) *nrec = t + 1; return t + 1; }
        if (players[0].playerstate == PST_DEAD) break;
    }
    return -1;
}

static void write_demo(const char *path, const step_t *run, int nrun) {
    FILE *f = fopen(path, "wb");
    byte hdr[13] = {109, (byte)skill_arg, 1, (byte)map_arg, 0, 0, 0, 0, 0, 1, 0, 0, 0};
    fwrite(hdr, 1, sizeof(hdr), f);
    for (int t = 0; t < nrun; t++) {
        byte b[4] = {(byte)run[t].fwd, (byte)run[t].side, (byte)((run[t].turn + 128) >> 8), run[t].buttons};
        fwrite(b, 1, 4, f);
    }
    for (int t = 0; t < 350; t++) { byte z[4] = {0, 0, 0, 0}; fwrite(z, 1, 4, f); }
    byte end = 0x80;
    fwrite(&end, 1, 1, f);
    fclose(f);
}

void SIM_Polish(void) {
    int a = M_CheckParmWithArgs("-simpolish", 2);
    const char *in = myargv[a + 1], *out = myargv[a + 2];
    int seconds = 600, nproc = (int)sysconf(_SC_NPROCESSORS_ONLN);
    if ((a = M_CheckParmWithArgs("-simmap", 1))) map_arg = atoi(myargv[a + 1]);
    if ((a = M_CheckParmWithArgs("-simskill", 1))) skill_arg = atoi(myargv[a + 1]);
    if ((a = M_CheckParmWithArgs("-simtime", 1))) seconds = atoi(myargv[a + 1]);
    int mut_max = 3, mut_win = 3; double mut_sd = 8;
    if ((a = M_CheckParmWithArgs("-simbold", 0)) || M_CheckParm("-simbold")) { mut_max = 8; mut_win = 6; mut_sd = 15; }
    if ((a = M_CheckParmWithArgs("-simseed", 1))) srand(atoi(myargv[a + 1])); else srand(7);
    static plan_t best, cand[64];
    int npol = 0;
    FILE *pf = fopen(in, "rb");
    memset(&best, 0, sizeof(best));
    if (!pf || fread(&npol, sizeof(int), 1, pf) != 1 || fread(&best, 1, sizeof(best), pf) < PLAN_V1_SIZE) I_Error("cannot read %s", in);
    fclose(pf);
    game_start();
    build_route();
    if (nproc > 64) nproc = 64;
    if (M_CheckParm("-simtrace")) {
        for (int t = 0; t < (npol + 40) * SEG; t++) {
            int seg = t / SEG < npol ? t / SEG : npol - 1;
            step_t st; plan_step(&best, seg, t, &st);
            player_t *pl = &players[0];
            double sp = hypot(mobj_full(pl->mo)->momx / 65536.0, mobj_full(pl->mo)->momy / 65536.0);
            printf("trace %3d x %5d y %5d speed %5.1f dist %6.0f side %3d turn %6d use %d ceil %d\n", t, pl->mo->xy.x >> 16, pl->mo->xy.y >> 16, sp,
                   dist_at(pl->mo->xy.x, pl->mo->xy.y), st.side, st.turn, st.buttons ? 1 : 0, 0);
            if (game_tic(&st)) { printf("trace exit %d\n", t + 1); break; }
        }
        exit(0);
    }
    int *res = mmap(NULL, sizeof(int) * 64, PROT_READ | PROT_WRITE, MAP_SHARED | MAP_ANONYMOUS, -1, 0);
    pid_t pid = fork();
    if (pid == 0) { res[0] = rollout(&best, npol, NULL, NULL); _exit(0); }
    waitpid(pid, NULL, 0);
    int best_t = res[0];
    if (best_t < 0) best_t = 1 << 30;
    printf("polish: start %d tics (%.2f s), %d segments, %d cores, %d s budget\n", best_t, best_t / 35.0, npol, nproc, seconds);
    fflush(stdout);
    time_t t_end = time(NULL) + seconds;
    long tries = 0;
    // structured sweep: insert a back-off of every start and length, keep the best, repeat
    if (M_CheckParm("-simsweep")) {
        for (int round = 0; round < 6; round++) {
            int jobs = npol * 6, bestj = -1, bestr = best_t;
            for (int j0 = 0; j0 < jobs; j0 += nproc) {
                int j1 = MIN(jobs, j0 + nproc);
                for (int j = j0; j < j1; j++) {
                    cand[j - j0] = best;
                    int st = j / 6, len = 1 + j % 6;
                    for (int q = st; q < st + len && q < npol; q++) cand[j - j0].back[q] = 1;
                    if (fork() == 0) { int r = rollout(&cand[j - j0], npol, NULL, NULL); res[j - j0] = r < 0 ? 1 << 30 : r; _exit(0); }
                }
                for (int j = j0; j < j1; j++) wait(NULL);
                for (int j = j0; j < j1; j++) if (res[j - j0] < bestr) { bestr = res[j - j0]; bestj = j; }
                tries += j1 - j0;
            }
            if (bestj < 0) { printf("polish: sweep %d found nothing\n", round); break; }
            int st = bestj / 6, len = 1 + bestj % 6;
            for (int q = st; q < st + len && q < npol; q++) best.back[q] = 1;
            printf("polish: sweep %d: back-off at segments %d..%d (tic %d): %d -> %d tics (%.2f s)\n", round, st, st + len - 1, st * SEG, best_t, bestr, bestr / 35.0);
            fflush(stdout);
            best_t = bestr;
        }
    }
    while (time(NULL) < t_end) {
        for (int k = 0; k < nproc; k++) {
            cand[k] = best;
            int muts = 1 + (rand() % mut_max);
            int center = rand() % npol;
            if (rand() % 3 == 0) {
                // block mutation: hold one strafe side through a stretch (every side change bleeds speed)
                int len = 3 + rand() % 8;
                signed char side = (rand() & 1) ? 1 : -1;
                for (int q = center; q < center + len && q < npol; q++) cand[k].side[q] = side;
                if (rand() & 1) for (int q = center; q < center + len && q < npol; q++) cand[k].off[q] *= 0.5f;
                continue;
            }
            for (int m = 0; m < muts; m++) {
                int s = center + (rand() % (2 * mut_win + 1)) - mut_win;
                if (s < 0 || s >= npol) continue;
                switch (rand() % 5) {
                    case 4: cand[k].back[s] = !cand[k].back[s]; break;
                    case 3: cand[k].noaim[s] = !cand[k].noaim[s]; break;
                    case 0: cand[k].off[s] += (float)(rnd_normal() * mut_sd); break;
                    case 1: cand[k].side[s] = (signed char)((rand() % 3) - 1); break;
                    default:
                        cand[k].look[s] += (float)(rnd_normal() * 3);
                        if (cand[k].look[s] < 2) cand[k].look[s] = 2;
                        if (cand[k].look[s] > 30) cand[k].look[s] = 30;
                }
            }
        }
        for (int k = 0; k < nproc; k++) {
            if (fork() == 0) { int r = rollout(&cand[k], npol, NULL, NULL); res[k] = r < 0 ? 1 << 30 : r; _exit(0); }
        }
        for (int k = 0; k < nproc; k++) wait(NULL);
        tries += nproc;
        int bk = -1;
        for (int k = 0; k < nproc; k++) if (res[k] <= best_t && (bk < 0 || res[k] < res[bk])) bk = k;
        if (bk >= 0) {
            if (res[bk] < best_t) {
                printf("polish: %ld tries, %d -> %d tics (%.2f s)\n", tries, best_t, res[bk], res[bk] / 35.0);
                fflush(stdout);
            }
            best_t = res[bk];
            best = cand[bk];
        }
    }
    printf("polish: done, %ld rollouts, best %d tics = %.2f s\n", tries, best_t, best_t / 35.0);
    // record the final run and write demo + policy
    static step_t run[MAX_TICS];
    int *nr = mmap(NULL, sizeof(int), PROT_READ | PROT_WRITE, MAP_SHARED | MAP_ANONYMOUS, -1, 0);
    step_t *shared_run = mmap(NULL, sizeof(step_t) * MAX_TICS, PROT_READ | PROT_WRITE, MAP_SHARED | MAP_ANONYMOUS, -1, 0);
    pid = fork();
    if (pid == 0) { rollout(&best, npol, shared_run, nr); _exit(0); }
    waitpid(pid, NULL, 0);
    memcpy(run, shared_run, sizeof(step_t) * *nr);
    write_demo(out, run, *nr);
    char pp[512];
    snprintf(pp, sizeof(pp), "%s.policy", out);
    pf = fopen(pp, "wb");
    fwrite(&npol, sizeof(int), 1, pf);
    fwrite(&best, sizeof(best), 1, pf);
    fclose(pf);
    printf("polish: wrote %s (%d tics) and its policy\n", out, *nr);
    exit(0);
}

// ---------------------------------------------------------------- main learner
void SIM_Main(void) {
    int p = M_CheckParmWithArgs("-sim", 1);
    const char *out_path = myargv[p + 1];
    int a;
    int pop = 160, iters = 4, elite = 20, hsegs = 12, commit_segs = 2, nproc = (int)sysconf(_SC_NPROCESSORS_ONLN);
    if ((a = M_CheckParmWithArgs("-simmap", 1))) map_arg = atoi(myargv[a + 1]);
    if ((a = M_CheckParmWithArgs("-simskill", 1))) skill_arg = atoi(myargv[a + 1]);
    if ((a = M_CheckParmWithArgs("-simpop", 1))) pop = atoi(myargv[a + 1]);
    if ((a = M_CheckParmWithArgs("-simiters", 1))) iters = atoi(myargv[a + 1]);
    if ((a = M_CheckParmWithArgs("-simhorizon", 1))) hsegs = atoi(myargv[a + 1]);
    if ((a = M_CheckParmWithArgs("-simseed", 1))) srand(atoi(myargv[a + 1])); else srand(1);
    if (hsegs > MAX_SEGS) hsegs = MAX_SEGS;
    if (elite > pop) elite = pop;

    game_start();
    build_route();
    printf("sim: E1M%d skill %d, start distance %.0f units, %d cores, population %d x %d iterations\n",
           map_arg, skill_arg + 1, dist_at(players[0].mo->xy.x, players[0].mo->xy.y), nproc, pop, iters);

    static step_t run[MAX_TICS];
    static plan_t policy;              // knobs of every committed segment, from tic 0
    int npol = 0;
    int nrun = 0, exited = -1;
    plan_t mean;
    memset(&mean, 0, sizeof(mean));
    float mu_off[MAX_SEGS], sd_off[MAX_SEGS], mu_look[MAX_SEGS], sd_look[MAX_SEGS], p_side[MAX_SEGS][3];
    float p_back[MAX_SEGS];
    for (int s = 0; s < MAX_SEGS; s++) p_back[s] = 0.06f;
    for (int s = 0; s < MAX_SEGS; s++) {
        mu_off[s] = 0; sd_off[s] = 12; mu_look[s] = 8; sd_look[s] = 4;
        p_side[s][0] = p_side[s][2] = 0.4f; p_side[s][1] = 0.2f;
        mean.off[s] = 0; mean.look[s] = 8; mean.side[s] = 1;
    }
    plan_t *cand = malloc(sizeof(plan_t) * pop);
    double *score = mmap(NULL, sizeof(double) * pop, PROT_READ | PROT_WRITE, MAP_SHARED | MAP_ANONYMOUS, -1, 0);
    int *exit_tic = mmap(NULL, sizeof(int) * pop, PROT_READ | PROT_WRITE, MAP_SHARED | MAP_ANONYMOUS, -1, 0);
    int *order = malloc(sizeof(int) * pop);

    while (exited < 0 && nrun < MAX_TICS - hsegs * SEG) {
        plan_t best_plan; double best_score = 1e30; int best_exit = -1;
        for (int it = 0; it < iters; it++) {
            for (int k = 0; k < pop; k++) {
                for (int s = 0; s < hsegs; s++) {
                    double o = mu_off[s] + sd_off[s] * rnd_normal();
                    cand[k].off[s] = (float)(o < -90 ? -90 : o > 90 ? 90 : o);
                    double l = mu_look[s] + sd_look[s] * rnd_normal();
                    cand[k].look[s] = (float)(l < 2 ? 2 : l > 30 ? 30 : l);
                    cand[k].noaim[s] = 0;
                    cand[k].back[s] = rnd_uniform() < p_back[s];
                    double r = rnd_uniform();
                    cand[k].side[s] = r < p_side[s][0] ? -1 : r < p_side[s][0] + p_side[s][1] ? 0 : 1;
                }
                if (k == 0 && it == 0) cand[k] = mean;   // always keep the previous plan as a candidate
            }
            // evaluate in forked copies, nproc at a time
            for (int k0 = 0; k0 < pop; k0 += nproc) {
                int k1 = MIN(pop, k0 + nproc);
                for (int k = k0; k < k1; k++) {
                    pid_t pid = fork();
                    if (pid == 0) {
                        int ex = -1;
                        for (int t = 0; t < hsegs * SEG && ex < 0; t++) {
                            step_t st;
                            plan_step(&cand[k], t / SEG, nrun + t, &st);
                            if (game_tic(&st)) ex = nrun + t + 1;
                        }
                        exit_tic[k] = ex;
                        score[k] = score_state(ex, nrun + hsegs * SEG);
                        _exit(0);
                    }
                }
                for (int k = k0; k < k1; k++) wait(NULL);
            }
            // rank and refit
            for (int k = 0; k < pop; k++) order[k] = k;
            for (int i = 1; i < pop; i++) { int v = order[i], j = i; while (j > 0 && score[order[j - 1]] > score[v]) { order[j] = order[j - 1]; j--; } order[j] = v; }
            if (score[order[0]] < best_score) { best_score = score[order[0]]; best_plan = cand[order[0]]; best_exit = exit_tic[order[0]]; }
            for (int s = 0; s < hsegs; s++) {
                double mo = 0, vo = 0, ml = 0, vl = 0, c[3] = {0, 0, 0};
                for (int e = 0; e < elite; e++) { mo += cand[order[e]].off[s]; ml += cand[order[e]].look[s]; c[cand[order[e]].side[s] + 1] += 1; }
                mo /= elite; ml /= elite;
                for (int e = 0; e < elite; e++) {
                    double d1 = cand[order[e]].off[s] - mo, d2 = cand[order[e]].look[s] - ml;
                    vo += d1 * d1; vl += d2 * d2;
                }
                mu_off[s] = (float)mo; sd_off[s] = (float)MAX(1.0, sqrt(vo / elite));
                mu_look[s] = (float)ml; sd_look[s] = (float)MAX(0.5, sqrt(vl / elite));
                for (int q = 0; q < 3; q++) p_side[s][q] = (float)(0.85 * c[q] / elite + 0.05);
                double nb = 0;
                for (int e = 0; e < elite; e++) nb += cand[order[e]].back[s];
                p_back[s] = (float)(0.85 * nb / elite + 0.03);
            }
        }
        // commit the head of the best plan (all of it when it reaches the exit)
        int commit = best_exit >= 0 ? best_exit - nrun : commit_segs * SEG;
        for (int k = 0; k * SEG < commit && npol < MAX_POLICY; k++) {
            policy.off[npol] = best_plan.off[k]; policy.side[npol] = best_plan.side[k]; policy.look[npol] = best_plan.look[k]; policy.back[npol] = best_plan.back[k]; npol++;
        }
        for (int t = 0; t < commit; t++) {
            plan_step(&best_plan, t / SEG, nrun, &run[nrun]);
            if (game_tic(&run[nrun++])) { exited = nrun; break; }
        }
        // warm start: shift the plan and the distribution by the committed segments
        int sh = commit_segs;
        for (int s = 0; s < MAX_SEGS; s++) {
            int f = s + sh;
            mean.off[s] = f < hsegs ? best_plan.off[f] : 0;
            mean.look[s] = f < hsegs ? best_plan.look[f] : 8;
            mean.side[s] = f < hsegs ? best_plan.side[f] : 1;
            mean.back[s] = f < hsegs ? best_plan.back[f] : 0;
            p_back[s] = mean.back[s] ? 0.7f : 0.06f;
            mu_off[s] = mean.off[s]; sd_off[s] = f < hsegs ? 6 : 12;
            mu_look[s] = mean.look[s]; sd_look[s] = f < hsegs ? 2 : 4;
            for (int q = 0; q < 3; q++) p_side[s][q] = 0.15f;
            p_side[s][mean.side[s] + 1] = 0.7f;
        }
        player_t *pl = &players[0];
        printf("sim: tic %4d  pos (%5d,%5d)  dist %6.0f  health %3d  best %.1f\n", nrun,
               pl->mo ? pl->mo->xy.x >> 16 : 0, pl->mo ? pl->mo->xy.y >> 16 : 0,
               pl->mo ? dist_at(pl->mo->xy.x, pl->mo->xy.y) : -1.0, pl->health, best_score);
        fflush(stdout);
        if (pl->playerstate == PST_DEAD) { printf("sim: died\n"); break; }
    }

    if (exited < 0) { printf("sim: no exit reached\n"); exit(1); }
    printf("sim: EXIT at tic %d = %.2f s (intermission shows %d s)\n", exited, exited / 35.0, exited / 35);

    // verify by replaying the committed inputs from a fresh start
    pid_t pid = fork();
    if (pid == 0) {
        game_start();
        for (int t = 0; t < nrun; t++) if (game_tic(&run[t])) { _exit(t + 1 == exited ? 0 : 2); }
        _exit(3);
    }
    int status = 0;
    waitpid(pid, &status, 0);
    printf("sim: replay check %s\n", WEXITSTATUS(status) == 0 ? "OK (deterministic)" : "FAILED");

    // vanilla v1.9 demo
    FILE *f = fopen(out_path, "wb");
    byte hdr[13] = {109, (byte)skill_arg, 1, (byte)map_arg, 0, 0, 0, 0, 0, 1, 0, 0, 0};
    fwrite(hdr, 1, sizeof(hdr), f);
    for (int t = 0; t < nrun; t++) {
        byte b[4] = {(byte)run[t].fwd, (byte)run[t].side, (byte)((run[t].turn + 128) >> 8), run[t].buttons};
        fwrite(b, 1, 4, f);
    }
    // ten idle seconds so playback shows the intermission with the time
    for (int t = 0; t < 350; t++) { byte z[4] = {0, 0, 0, 0}; fwrite(z, 1, 4, f); }
    byte end = 0x80;
    fwrite(&end, 1, 1, f);
    fclose(f);
    printf("sim: wrote %s (%d tics)\n", out_path, nrun);
    {
        char pp[512];
        snprintf(pp, sizeof(pp), "%s.policy", out_path);
        FILE *pf = fopen(pp, "wb");
        fwrite(&npol, sizeof(int), 1, pf);
        fwrite(&policy, sizeof(policy), 1, pf);
        fclose(pf);
        printf("sim: wrote %s (%d segments)\n", pp, npol);
    }
    exit(0);
}

#endif
