//
// Ghost race layer on top of the Doom engine.
//
// The browser (or Node) owns the clock. It feeds one command per tic and asks for frames
// whenever it wants one. Rendering never changes game state, so a list of commands always
// produces the same run on every machine.
//
// SPDX-License-Identifier: GPL-2.0-or-later
//
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <emscripten.h>

#include "doomdef.h"
#include "doomstat.h"
#include "doomgeneric.h"
#include "d_player.h"
#include "g_game.h"
#include "d_main.h"
#include "hu_stuff.h"
#include "i_sound.h"
#include "i_video.h"
#include "opl.h"
#include "opl_internal.h"
#include "opl_queue.h"
#include "opl3.h"
#include "p_local.h"
#include "p_tick.h"
#include "r_main.h"
#include "r_state.h"
#include "s_sound.h"
#include "st_stuff.h"
#include "v_video.h"
#include "w_wad.h"
#include "z_zone.h"
#include "r_things.h"
#include "race.h"

void R_ProjectSprite(mobj_t *thing);
void R_ExecuteSetViewSize(void);

#define API EMSCRIPTEN_KEEPALIVE
#define MAX_GHOSTS 3
#define GHOST_TICS (35 * 180)

// ------------------------------------------------------------------ platform hooks

static uint32_t clock_ms;

void DG_Init(void) {}
void DG_DrawFrame(void) {}
void DG_SleepMs(uint32_t ms) { clock_ms += ms; }
uint32_t DG_GetTicksMs(void) { return clock_ms += 30; }
int DG_GetKey(int *pressed, unsigned char *key) { return 0; }
void DG_SetWindowTitle(const char *title) {}

// ------------------------------------------------------------------ sound effects

int snd_sfxdevice = SNDDEVICE_SB, snd_musicdevice = SNDDEVICE_NONE;
int snd_samplerate = 44100, snd_cachesize, snd_maxslicetime_ms = 28;
char *snd_musiccmd = "";
static int muted = 1;

EM_JS(void, js_sfx, (int lump, int channel, int vol, int sep), {
    if (Module.onSfx) Module.onSfx(lump, channel, vol, sep);
});
EM_JS(void, js_sfx_stop, (int channel), {
    if (Module.onSfxStop) Module.onSfxStop(channel);
});

void I_InitSound(boolean use_sfx_prefix) {}
void I_ShutdownSound(void) {}
void I_UpdateSound(void) {}
void I_UpdateSoundParams(int channel, int vol, int sep) {}
void I_PrecacheSounds(sfxinfo_t *sounds, int num_sounds) {}
void I_BindSoundVariables(void) {}
boolean I_SoundIsPlaying(int channel) { return false; }

int I_GetSfxLumpNum(sfxinfo_t *sfx) {
    char name[9];
    while (sfx->link) sfx = sfx->link;
    snprintf(name, sizeof name, "ds%s", sfx->name);
    return W_CheckNumForName(name);
}

int I_StartSound(sfxinfo_t *sfx, int channel, int vol, int sep) {
    if (!muted && sfx->lumpnum >= 0) js_sfx(sfx->lumpnum, channel, vol, sep);
    return channel;
}

void I_StopSound(int channel) {
    if (!muted) js_sfx_stop(channel);
}

// The engine's own music calls stay silent. The page starts the song itself.
void I_InitMusic(void) {}
void I_ShutdownMusic(void) {}
void I_SetMusicVolume(int volume) {}
void I_PauseSong(void) {}
void I_ResumeSong(void) {}
void *I_RegisterSong(void *data, int len) { return NULL; }
void I_UnRegisterSong(void *handle) {}
void I_PlaySong(void *handle, boolean looping) {}
void I_StopSong(void) {}
boolean I_MusicIsPlaying(void) { return false; }

// ------------------------------------------------------------------ OPL music, pulled by JS

static opl3_chip chip;
static opl_callback_queue_t *queue;
static uint64_t opl_now;
static int opl_reg;

opl_init_result_t OPL_Init(unsigned int port) {
    queue = OPL_Queue_Create();
    OPL3_Reset(&chip, snd_samplerate);
    return OPL_INIT_OPL3;
}
void OPL_Shutdown(void) {}
void OPL_SetSampleRate(unsigned int rate) {}
void OPL_WriteRegister(int reg, int value) { OPL3_WriteRegBuffered(&chip, reg, value); }
void OPL_WritePort(opl_port_t port, unsigned int value) {
    if (port == OPL_DATA_PORT) OPL_WriteRegister(opl_reg, value);
    else opl_reg = value;
}
unsigned int OPL_ReadPort(opl_port_t port) { return 0; }
unsigned int OPL_ReadStatus(void) { return 0; }
void OPL_InitRegisters(int opl3) {
    int bank, r;
    for (bank = 0; bank <= (opl3 ? 0x100 : 0); bank += 0x100) {
        for (r = OPL_REGS_LEVEL; r <= OPL_REGS_LEVEL + OPL_NUM_OPERATORS; r++)
            OPL_WriteRegister(r | bank, 0x3f);
        for (r = OPL_REGS_ATTACK; r <= OPL_REGS_WAVEFORM + OPL_NUM_OPERATORS; r++)
            OPL_WriteRegister(r | bank, 0);
        for (r = 1; r < OPL_REGS_LEVEL; r++)
            OPL_WriteRegister(r | bank, 0);
    }
    OPL_WriteRegister(OPL_REG_WAVEFORM_ENABLE, 0x20);
    OPL_WriteRegister(OPL_REG_FM_MODE, 0x40);
    if (opl3) OPL_WriteRegister(OPL_REG_NEW, 0x01);
}
void OPL_SetCallback(uint64_t us, opl_callback_t callback, void *data) {
    OPL_Queue_Push(queue, callback, data, opl_now + us);
}
void OPL_AdjustCallbacks(float factor) {
    OPL_Queue_AdjustCallbacks(queue, opl_now, factor);
}
void OPL_ClearCallbacks(void) { OPL_Queue_Clear(queue); }
void OPL_Lock(void) {}
void OPL_Unlock(void) {}
void OPL_SetPaused(int paused) {}

API int race_music_start(const char *lump) {
    int num = W_CheckNumForName((char *) lump);
    static void *song;
    static int ready;
    if (num < 0) return 0;
    if (!ready && !(ready = music_opl_module.Init())) return 0;
    if (song) { music_opl_module.StopSong(); music_opl_module.UnRegisterSong(song); }
    music_opl_module.SetMusicVolume(100);
    song = music_opl_module.RegisterSong(W_CacheLumpNum(num, PU_STATIC), W_LumpLength(num));
    if (!song) return 0;
    music_opl_module.PlaySong(song, true);
    return 1;
}

// Interleaved stereo, 44.1 kHz, signed 16 bit.
API void race_music_render(int16_t *out, int frames) {
    while (frames > 0) {
        opl_callback_t callback;
        void *data;
        int n = frames;
        if (!OPL_Queue_IsEmpty(queue)) {
            int64_t wait = (int64_t) (OPL_Queue_Peek(queue) - opl_now);
            int64_t due = wait <= 0 ? 0 : (wait * snd_samplerate + OPL_SECOND - 1) / (int64_t) OPL_SECOND;
            if (due < n) n = (int) due;
        }
        if (n > 0) {
            OPL3_GenerateStream(&chip, out, n);
            out += n * 2;
            frames -= n;
            opl_now += (uint64_t) n * OPL_SECOND / snd_samplerate;
            if (frames > 0) opl_now++;      // rounding: never fall short of the event
        }
        while (!OPL_Queue_IsEmpty(queue) && opl_now >= OPL_Queue_Peek(queue)) {
            if (!OPL_Queue_Pop(queue, &callback, &data)) break;
            callback(data);
        }
    }
}

// ------------------------------------------------------------------ interpolation

extern gameaction_t gameaction;

int race_tic;                   // stamp for mobj_t.otic

static fixed_t *old_floor, *old_ceiling, *new_floor, *new_ceiling;
static int old_sectors;
static fixed_t old_viewz;
static fixed_t frac = FRACUNIT;
static angle_t extra_angle;
static angle_t old_angle;
static int lerp_angle;

static fixed_t lerp(fixed_t a, fixed_t b) { return a + FixedMul(b - a, frac); }

static void remember_positions(void) {
    thinker_t *t;
    int i;
    race_tic++;
    for (t = thinkercap.next; t != &thinkercap; t = t->next) {
        if (t->function.acp1 == (actionf_p1) P_MobjThinker) {
            mobj_t *m = (mobj_t *) t;
            m->ox = m->x; m->oy = m->y; m->oz = m->z; m->otic = race_tic;
        }
    }
    if (old_sectors < numsectors) {
        old_sectors = numsectors;
        old_floor = realloc(old_floor, numsectors * sizeof(fixed_t));
        old_ceiling = realloc(old_ceiling, numsectors * sizeof(fixed_t));
        new_floor = realloc(new_floor, numsectors * sizeof(fixed_t));
        new_ceiling = realloc(new_ceiling, numsectors * sizeof(fixed_t));
    }
    for (i = 0; i < numsectors; i++) {
        old_floor[i] = sectors[i].floorheight;
        old_ceiling[i] = sectors[i].ceilingheight;
    }
    old_viewz = players[0].viewz;
    old_angle = players[0].mo->angle;
}

void race_mobj_position(const mobj_t *m, fixed_t *x, fixed_t *y, fixed_t *z) {
    if (m->otic != race_tic || abs(m->x - m->ox) > 64 * FRACUNIT || abs(m->y - m->oy) > 64 * FRACUNIT) {
        *x = m->x; *y = m->y; *z = m->z;
        return;
    }
    *x = lerp(m->ox, m->x); *y = lerp(m->oy, m->y); *z = lerp(m->oz, m->z);
}

static int chase_view(void);

void race_setup_view(player_t *player) {
    fixed_t z;
    if (race_chase && chase_view()) return;
    race_mobj_position(player->mo, &viewx, &viewy, &z);
    viewz = lerp(old_viewz, player->viewz);
    if (lerp_angle)
        viewangle = old_angle + (angle_t) (int) (((int64_t) (int) (player->mo->angle - old_angle) * frac) >> FRACBITS);
    else
        viewangle = player->mo->angle + extra_angle;
}

// ------------------------------------------------------------------ ghosts

typedef struct { fixed_t x, y, z; angle_t angle; int sprite, frame; } ghost_pos_t;
typedef struct { int tics; ghost_pos_t *pos; } ghost_t;

static ghost_t ghosts[MAX_GHOSTS];

static ghost_pos_t *ghost_at(int slot, int tic) {
    ghost_t *g = &ghosts[slot];
    return &g->pos[tic < 0 ? 0 : tic < g->tics ? tic : g->tics - 1];
}

// Follows ghost 0 on its own track, a third of a second behind, and looks at it. Its own track
// is always free of walls, which an ordinary camera behind the back would not be.
static int chase_view(void) {
    enum { BEHIND = 11 };
    int i;
    int64_t cx = 0, cy = 0, cz = 0, tx = 0, ty = 0;
    if (!ghosts[0].tics) return 0;
    for (i = -2; i <= 2; i++) {     // average over a few tics, so the picture stays calm
        ghost_pos_t *a = ghost_at(0, leveltime - BEHIND - 1 + i), *b = ghost_at(0, leveltime - BEHIND + i);
        ghost_pos_t *c = ghost_at(0, leveltime - 1 + i), *d = ghost_at(0, leveltime + i);
        cx += lerp(a->x, b->x); cy += lerp(a->y, b->y); cz += lerp(a->z, b->z);
        tx += lerp(c->x, d->x); ty += lerp(c->y, d->y);
    }
    viewx = cx / 5; viewy = cy / 5; viewz = cz / 5 + 46 * FRACUNIT;
    if (leveltime < 6) viewangle = players[0].mo->angle;
    else viewangle = R_PointToAngle2(viewx, viewy, tx / 5, ty / 5);
    return 1;
}
static byte *tranmap;           // tranmap[(below << 8) | ghost pixel]

static int nearest(const byte *pal, int r, int g, int b) {
    int i, best = 0, best_d = 1 << 30;
    for (i = 0; i < 256; i++) {
        int dr = pal[i * 3] - r, dg = pal[i * 3 + 1] - g, db = pal[i * 3 + 2] - b;
        int d = dr * dr * 2 + dg * dg * 4 + db * db * 3;
        if (d < best_d) { best_d = d; best = i; }
    }
    return best;
}

static void init_ghost_colours(void) {
    // gold for the AI, blue for a rival, violet for your own best
    static const int tint[MAX_GHOSTS][3] = {{255, 190, 40}, {70, 150, 255}, {235, 90, 235}};
    const byte *pal = W_CacheLumpName("PLAYPAL", PU_STATIC);
    int g, i, j;
    for (g = 0; g < MAX_GHOSTS; g++) {
        for (i = 0; i < 256; i++) {
            int r = pal[i * 3], gr = pal[i * 3 + 1], b = pal[i * 3 + 2];
            int lum = (r * 3 + gr * 5 + b * 2) / 10;
            lum = lum * 5 / 3 + 25;
            if (lum > 255) lum = 255;
            translationtables[g * 256 + i] =
                nearest(pal, tint[g][0] * lum / 255, tint[g][1] * lum / 255, tint[g][2] * lum / 255);
        }
    }
    tranmap = malloc(65536);
    for (i = 0; i < 256; i++)
        for (j = 0; j < 256; j++)
            tranmap[(i << 8) | j] = nearest(pal,
                (pal[i * 3] * 35 + pal[j * 3] * 65) / 100,
                (pal[i * 3 + 1] * 35 + pal[j * 3 + 1] * 65) / 100,
                (pal[i * 3 + 2] * 35 + pal[j * 3 + 2] * 65) / 100);
}

extern byte *ylookup[];
extern int columnofs[];

void race_draw_ghost_column(void) {
    int count = dc_yh - dc_yl;
    byte *dest;
    fixed_t step = dc_iscale, f;
    if (count < 0) return;
    dest = ylookup[dc_yl] + columnofs[dc_x];
    f = dc_texturemid + (dc_yl - centery) * step;
    do {
        *dest = tranmap[(*dest << 8) | dc_translation[dc_source[f >> FRACBITS]]];
        dest += SCREENWIDTH;
        f += step;
    } while (count--);
}

static int trail_slot = -1, trail_from;

// Orbs along the route of one ghost, so that nobody has to know the level.
static void project_trail(void) {
    ghost_t *g;
    int i;
    if (trail_slot < 0 || !ghosts[trail_slot].tics) return;
    g = &ghosts[trail_slot];
    for (i = (trail_from / 9 + 1) * 9; i < g->tics - 1 && i < trail_from + 160; i += 9) {
        vissprite_t *before = vissprite_p;
        mobj_t m;
        memset(&m, 0, sizeof m);
        m.x = g->pos[i].x; m.y = g->pos[i].y; m.z = g->pos[i].z + 14 * FRACUNIT;
        m.sprite = SPR_BAL1; m.frame = (leveltime >> 2) & 1;
        m.flags = GHOST_FLAG | ((trail_slot + 1) << MF_TRANSSHIFT);
        R_ProjectSprite(&m);
        if (vissprite_p != before) vissprite_p[-1].colormap = colormaps;
    }
}

void race_project_ghosts(void) {
    int g, tic = leveltime;
    project_trail();
    rush_draw();

    for (g = 0; g < MAX_GHOSTS; g++) {
        mobj_t m;
        ghost_pos_t *a, *b;
        vissprite_t *before = vissprite_p;
        fixed_t dx, dy;
        if (!ghosts[g].tics) continue;
        b = &ghosts[g].pos[tic < ghosts[g].tics ? tic : ghosts[g].tics - 1];
        a = &ghosts[g].pos[tic < 1 ? 0 : tic - 1 < ghosts[g].tics ? tic - 1 : ghosts[g].tics - 1];
        memset(&m, 0, sizeof m);
        m.x = lerp(a->x, b->x); m.y = lerp(a->y, b->y); m.z = lerp(a->z, b->z);
        m.angle = b->angle; m.sprite = b->sprite; m.frame = b->frame & FF_FRAMEMASK;
        dx = abs(m.x - viewx) >> FRACBITS; dy = abs(m.y - viewy) >> FRACBITS;
        if (dx < 40 && dy < 40) continue;   // do not cover the whole screen
        m.flags = GHOST_FLAG | ((g + 1) << MF_TRANSSHIFT);
        R_ProjectSprite(&m);
        if (vissprite_p != before) vissprite_p[-1].colormap = colormaps;
    }
}

static void snapshot(ghost_pos_t *p) {
    mobj_t *m = players[0].mo;
    p->x = m->x; p->y = m->y; p->z = m->z; p->angle = m->angle;
    p->sprite = m->sprite; p->frame = m->frame;
}

// ------------------------------------------------------------------ API

API void race_init(void) {
    static char *argv[] = {"doom", "-iwad", "doom1.wad", NULL};
    extern int screenblocks;
    doomgeneric_Create(3, argv);
    init_ghost_colours();
    screenblocks = 10;
    R_SetViewSize(10, 0);
    R_ExecuteSetViewSize();
}

API void race_mute(int on) { muted = on; }

API void race_start(int episode, int map, int skill) {
    G_InitNew(skill, episode, map);
    gameaction = ga_nothing;
    ST_Start();
    remember_positions();
    frac = FRACUNIT;
}

// 0 = running, 1 = level finished, 2 = dead
API int race_step(int forward, int side, int turn, int buttons) {
    ticcmd_t *cmd = &players[0].cmd;
    int i;
    if (gameaction == ga_completed) return 1;
    remember_positions();
    memset(cmd, 0, sizeof *cmd);
    cmd->forwardmove = forward;
    cmd->sidemove = side;
    cmd->angleturn = turn << 8;
    cmd->buttons = buttons & 0x3f;
    for (i = 0; i < MAXPLAYERS; i++)
        if (playeringame[i] && players[i].playerstate == PST_REBORN) return 2;
    P_Ticker();
    ST_Ticker();
    HU_Ticker();
    gametic++;
    if (gameaction == ga_completed) return 1;
    return players[0].playerstate == PST_LIVE ? 0 : 2;
}

API int race_tics(void) { return leveltime; }

API int race_stat(int which) {
    mobj_t *m = players[0].mo;
    switch (which) {
        case 0: return m->x >> 12;
        case 1: return m->y >> 12;
        case 2: return players[0].health;
        case 3: return players[0].killcount;
        case 4: return P_AproxDistance(m->momx, m->momy) >> 8;
        case 5: return m->angle >> 16;
        case 6: return totalkills;
        case 7: return race_uses;
    }
    return 0;
}

// Cheap fingerprint of the simulation, used by the tests.
API unsigned race_hash(void) {
    unsigned h = 2166136261u;
    thinker_t *t;
    extern int prndindex;
#define MIX(v) (h = (h ^ (unsigned) (v)) * 16777619u)
    for (t = thinkercap.next; t != &thinkercap; t = t->next)
        if (t->function.acp1 == (actionf_p1) P_MobjThinker) {
            mobj_t *m = (mobj_t *) t;
            MIX(m->x); MIX(m->y); MIX(m->z); MIX(m->angle); MIX(m->health); MIX(m->tics);
        }
    MIX(prndindex); MIX(leveltime);
    return h;
}

API void race_ghost_clear(int slot) { if (slot >= 0 && slot < MAX_GHOSTS) ghosts[slot].tics = 0; }

// Shows the route of a ghost from the given tic on. slot -1 hides it.
API void race_trail(int slot, int from) { trail_slot = slot < MAX_GHOSTS ? slot : -1; trail_from = from; }

// Call once after race_start and once after every race_step while a ghost run is simulated.
API void race_ghost_record(int slot) {
    ghost_t *g;
    if (slot < 0 || slot >= MAX_GHOSTS) return;
    g = &ghosts[slot];
    if (!g->pos) g->pos = malloc(GHOST_TICS * sizeof(ghost_pos_t));
    if (g->tics < GHOST_TICS) snapshot(&g->pos[g->tics++]);
}

// alpha 0..65536 between the last two tics. spectate = 1 interpolates the angle (replays),
// 2 flies behind ghost 0, 0 adds extra (mouse movement the game has not consumed yet, in 1/65536 turns).
API uint32_t *race_render(int alpha, int extra, int spectate) {
    static uint32_t rgba[SCREENWIDTH * SCREENHEIGHT];
    static const byte *pal;
    const byte *p;
    int i;
    frac = alpha;
    extra_angle = (angle_t) extra << 16;
    lerp_angle = spectate;
    race_chase = spectate == 2;
    if (!pal) pal = W_CacheLumpName("PLAYPAL", PU_STATIC);

    for (i = 0; i < numsectors; i++) {
        new_floor[i] = sectors[i].floorheight;
        new_ceiling[i] = sectors[i].ceilingheight;
        sectors[i].floorheight = lerp(old_floor[i], new_floor[i]);
        sectors[i].ceilingheight = lerp(old_ceiling[i], new_ceiling[i]);
    }
    R_RenderPlayerView(&players[0]);
    for (i = 0; i < numsectors; i++) {
        sectors[i].floorheight = new_floor[i];
        sectors[i].ceilingheight = new_ceiling[i];
    }
    ST_Drawer(false, true);

    p = pal + race_palette * 768;
    for (i = 0; i < SCREENWIDTH * SCREENHEIGHT; i++) {
        const byte *c = p + I_VideoBuffer[i] * 3;
        rgba[i] = 0xff000000u | c[2] << 16 | c[1] << 8 | c[0];
    }
    return rgba;
}

int race_palette;
int race_uses;
int race_chase;

// Map lines for the route picture: x1, y1, x2, y2, two sided.
API int race_map_lines(int16_t *out, int max) {
    int i, n = 0;
    for (i = 0; i < numlines && n < max; i++, n++) {
        *out++ = lines[i].v1->x >> FRACBITS; *out++ = lines[i].v1->y >> FRACBITS;
        *out++ = lines[i].v2->x >> FRACBITS; *out++ = lines[i].v2->y >> FRACBITS;
        *out++ = (lines[i].flags & ML_DONTDRAW) ? 2 : lines[i].backsector ? 1 : 0;
    }
    return n;
}

API const byte *race_lump(int num) { return W_CacheLumpNum(num, PU_STATIC); }
API int race_lump_size(int num) { return W_LumpLength(num); }
