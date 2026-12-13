// SPDX-License-Identifier: GPL-2.0-or-later
// Headless POSIX platform and stdin/stdout adapter for DoomGeneric.

#include <errno.h>
#include <limits.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

#include "d_loop.h"
#include "doomstat.h"
#include "g_game.h"
#include "i_system.h"
#include "i_timer.h"
#include "i_video.h"
#include "m_argv.h"
#include "m_menu.h"
#include "r_local.h"
#include "w_wad.h"
#include "z_zone.h"

void D_DoomMain(void);
void D_Display(void);
extern byte consistancy[MAXPLAYERS][BACKUPTICS];

int worker_num_players = 1;
int worker_console_player = 0;

static byte pixels[SCREENWIDTH * SCREENHEIGHT];
static byte palette[256 * 3];
static int first_column, end_column;
static int scale_x = 1, scale_y = 1;

byte *I_VideoBuffer = pixels;
boolean screenvisible;
boolean screensaver_mode;
int usegamma;
// Legacy menu/control globals; no platform input device is polled.
int usemouse;
int vanilla_keyboard_mapping = 1;
float mouse_acceleration = 2.0f;
int mouse_threshold = 10;

void I_InitGraphics(void)
{
    I_SetPalette(W_CacheLumpName("PLAYPAL", PU_CACHE));
    screenvisible = true;
}

void I_SetPalette(byte *rgb)
{
    // Keep Doom's active PLAYPAL RGB triples, including damage/pickup flashes.
    memcpy(palette, rgb, sizeof(palette));
}

int I_GetPaletteIndex(int r, int g, int b)
{
    int best = 0;
    int distance = INT_MAX;
    for (int i = 0; i < 256; ++i)
    {
        int dr = r - palette[3 * i];
        int dg = g - palette[3 * i + 1];
        int db = b - palette[3 * i + 2];
        int d = dr * dr + dg * dg + db * db;
        if (d < distance)
        {
            best = i;
            distance = d;
        }
    }
    return best;
}

void I_ReadScreen(byte *out) { memcpy(out, pixels, sizeof(pixels)); }
void I_ShutdownGraphics(void) {}
void I_BindVideoVariables(void) {}
void I_CheckIsScreensaver(void) {}
void I_DisplayFPSDots(boolean dots_on) { (void)dots_on; }
void I_BeginRead(void) {}
void I_EndRead(void) {}
void I_StartFrame(void) {}
void I_StartTic(void) {}
void I_UpdateNoBlit(void) {}
void I_FinishUpdate(void) {}  // The protocol sends once after D_Display returns.

void I_InitTimer(void) {}
int I_GetTime(void) { return gametic; }
int I_GetTimeMS(void)
{
    int64_t ms = (int64_t)gametic * 1000 / TICRATE;
    return ms > INT_MAX ? INT_MAX : (int)ms;
}
void I_Sleep(int ms) { (void)ms; }
void I_WaitVBL(int count) { (void)count; }

// Read one bounded line. A short read only counts as clean EOF between lines.
static int read_step(char line[256])
{
    for (int i = 0; i < 256; ++i)
    {
        int ch = fgetc(stdin);
        if (ch == EOF)
            return i == 0 && !ferror(stdin) ? 0 : -1;
        if (ch == '\n')
        {
            line[i] = '\0';
            return 1;
        }
        if (ch < 32 || ch > 126)
            return -1;
        line[i] = (char)ch;
    }
    return -1;
}

// Parse a decimal field without accepting a prefix, overflow, or extra fields.
static int field(const char **cursor, int min, int max, char separator, int *out)
{
    const char *p = *cursor;
    int negative = *p == '-' && min < 0;
    int limit = negative ? -min : max;
    int n = 0;
    if (negative)
        ++p;
    if (*p < '0' || *p > '9')
        return 0;
    do
    {
        int digit = *p++ - '0';
        if (n > (limit - digit) / 10)
            return 0;
        n = n * 10 + digit;
    } while (*p >= '0' && *p <= '9');
    n = negative ? -n : n;
    if (*p != separator || n < min || n > max)
        return 0;
    *cursor = p + (separator != '\0');
    *out = n;
    return 1;
}

static int parse_command(const char *line, int *seq, ticcmd_t cmds[MAXPLAYERS], int *render)
{
    int count;
    memset(cmds, 0, sizeof(ticcmd_t) * MAXPLAYERS);
    if (strncmp(line, "STEP ", 5) == 0)
    {
        if (worker_num_players != 1)
            return 0;
        line += 5;
        count = 1;
        *render = 1;
    }
    else if (strncmp(line, "MSTEP ", 6) == 0)
    {
        line += 6;
        count = worker_num_players;
        *render = 1;
    }
    else if (strncmp(line, "MSIM ", 5) == 0)
    {
        line += 5;
        count = worker_num_players;
        *render = 0;
    }
    else
    {
        return 0;
    }

    if (!field(&line, 1, INT32_MAX, ' ', seq))
        return 0;
    for (int i = 0; i < count; ++i)
    {
        int forward, side, turn, buttons;
        char last_sep = (i + 1 == count) ? '\0' : ' ';
        if (!field(&line, -127, 127, ' ', &forward)
            || !field(&line, -127, 127, ' ', &side)
            || !field(&line, -32768, 32767, ' ', &turn)
            || !field(&line, 0, 127, last_sep, &buttons))
            return 0;
        cmds[i] = (ticcmd_t){.forwardmove = forward, .sidemove = side,
                             .angleturn = turn, .buttons = buttons};
    }
    return 1;
}

static int parse_digit(const char *s, int min, int max, int *out)
{
    if (!s || s[0] < '0' + min || s[0] > '0' + max || s[1] != '\0')
        return 0;
    *out = s[0] - '0';
    return 1;
}

// Parse a tile role: full, left, right, or x<start>-<end> for the half-open
// absolute column range [start, end). Numbers are canonical base-10: no sign,
// no leading zero except a lone 0, and 0 <= start < end <= SCREENWIDTH.
static int parse_column(const char **cursor, int *out)
{
    const char *p = *cursor;
    int n = 0;
    if (*p < '0' || *p > '9')
        return 0;
    if (*p == '0')
    {
        ++p;
    }
    else
    {
        while (*p >= '0' && *p <= '9')
        {
            n = n * 10 + (*p++ - '0');
            if (n > SCREENWIDTH)
                return 0;
        }
    }
    *cursor = p;
    *out = n;
    return 1;
}

static int parse_tile(const char *tile, int *first, int *end)
{
    if (strcmp(tile, "full") == 0)
    {
        *first = 0;
        *end = SCREENWIDTH;
        return 1;
    }
    if (strcmp(tile, "left") == 0)
    {
        *first = 0;
        *end = SCREENWIDTH / 2;
        return 1;
    }
    if (strcmp(tile, "right") == 0)
    {
        *first = SCREENWIDTH / 2;
        *end = SCREENWIDTH;
        return 1;
    }
    if (tile[0] != 'x')
        return 0;
    const char *p = tile + 1;
    int start, stop;
    if (!parse_column(&p, &start) || *p != '-')
        return 0;
    ++p;
    if (!parse_column(&p, &stop) || *p != '\0')
        return 0;
    if (start >= stop || stop > SCREENWIDTH)
        return 0;
    *first = start;
    *end = stop;
    return 1;
}

// Output scale: 1 is full resolution, 2x1 keeps even columns, 2 keeps even
// columns and even rows. Raster work is skipped at the same strides.
static int parse_scale(const char *scale, int *sx, int *sy)
{
    if (strcmp(scale, "1") == 0)
    {
        *sx = 1;
        *sy = 1;
        return 1;
    }
    if (strcmp(scale, "2x1") == 0)
    {
        *sx = 2;
        *sy = 1;
        return 1;
    }
    if (strcmp(scale, "2") == 0)
    {
        *sx = 2;
        *sy = 2;
        return 1;
    }
    return 0;
}

static void send_frame(FILE *out, int seq)
{
    // Even-column sampling: absolute columns that are multiples of scale_x.
    int first_even = first_column + ((scale_x - (first_column % scale_x)) % scale_x);
    size_t width = (end_column + scale_x - 1) / scale_x - (first_column + scale_x - 1) / scale_x;
    byte line[SCREENWIDTH];
    if (fprintf(out, "FRAME %d\n", seq) < 0
        || fwrite(palette, 1, sizeof(palette), out) != sizeof(palette))
        I_Error("Writing frame %d failed", seq);
    for (int y = 0; y < SCREENHEIGHT; y += scale_y)
    {
        size_t n = 0;
        for (int x = first_even; x < end_column; x += scale_x)
            line[n++] = pixels[y * SCREENWIDTH + x];
        if (n != width || fwrite(line, 1, n, out) != n)
            I_Error("Writing frame %d failed", seq);
    }
    if (fflush(out) == EOF)
        I_Error("Flushing frame %d failed", seq);
}

int main(int argc, char **argv)
{
    char *wad = NULL;
    const char *tile = NULL;
    const char *scale = NULL;
    const char *players_arg = NULL;
    const char *player_arg = NULL;
    const char *deathmatch_arg = NULL;
    int deathmatch_mode = 0;

    if (argc < 5 || (argc % 2) == 0)
        goto usage;
    for (int i = 1; i < argc; i += 2)
    {
        if (!wad && strcmp(argv[i], "--wad") == 0)
            wad = argv[i + 1];
        else if (!tile && strcmp(argv[i], "--tile") == 0)
            tile = argv[i + 1];
        else if (!scale && strcmp(argv[i], "--scale") == 0)
            scale = argv[i + 1];
        else if (!players_arg && strcmp(argv[i], "--players") == 0)
            players_arg = argv[i + 1];
        else if (!player_arg && strcmp(argv[i], "--player") == 0)
            player_arg = argv[i + 1];
        else if (!deathmatch_arg && strcmp(argv[i], "--deathmatch") == 0)
            deathmatch_arg = argv[i + 1];
        else
            goto usage;
    }
    if (!wad || wad[0] != '/' || !tile)
        goto usage;
    if (!scale)
        scale = "1";
    if (players_arg && !parse_digit(players_arg, 1, MAXPLAYERS, &worker_num_players))
        goto usage;
    if (player_arg && !parse_digit(player_arg, 0, MAXPLAYERS - 1, &worker_console_player))
        goto usage;
    if (worker_console_player < 0 || worker_console_player >= worker_num_players)
        goto usage;
    if (deathmatch_arg && !parse_digit(deathmatch_arg, 0, 2, &deathmatch_mode))
        goto usage;

    if (!parse_tile(tile, &first_column, &end_column)
        || !parse_scale(scale, &scale_x, &scale_y))
        goto usage;
    R_SetRasterColumns(first_column, end_column);
    R_SetRasterScale(scale_x, scale_y);

    // Existing engine printf() calls must never reach the binary stream.
    int fd = dup(STDOUT_FILENO);
    FILE *out;
    if (fd < 0 || !(out = fdopen(fd, "wb")) || dup2(STDERR_FILENO, STDOUT_FILENO) < 0)
    {
        fprintf(stderr, "Setting up worker pipes: %s\n", strerror(errno));
        return EXIT_FAILURE;
    }
    setvbuf(stdout, NULL, _IOLBF, 0);

    char *doom_argv[16];
    int doom_argc = 0;
    doom_argv[doom_argc++] = argv[0];
    doom_argv[doom_argc++] = "-iwad";
    doom_argv[doom_argc++] = wad;
    doom_argv[doom_argc++] = "-warp";
    doom_argv[doom_argc++] = "1";
    doom_argv[doom_argc++] = "1";
    doom_argv[doom_argc++] = "-skill";
    doom_argv[doom_argc++] = "3";
    doom_argv[doom_argc++] = "-nosound";
    doom_argv[doom_argc++] = "-nogui";
    if (worker_num_players > 1)
        doom_argv[doom_argc++] = "-solo-net";
    if (deathmatch_mode == 1)
        doom_argv[doom_argc++] = "-deathmatch";
    else if (deathmatch_mode == 2)
        doom_argv[doom_argc++] = "-altdeath";
    doom_argv[doom_argc] = NULL;
    myargc = doom_argc;
    myargv = doom_argv;
    // G_InitNew resets both Doom RNG indices before loading E1M1. No tic
    // is run by D_DoomMain in this build, so STEP/MSTEP/MSIM 1 drives the first tic.
    D_DoomMain();
    if (fputs("READY\n", out) == EOF || fflush(out) == EOF)
        I_Error("Writing READY failed");

    ticcmd_t cmds[MAXPLAYERS] = {{0}};
    netcmds = cmds;
    for (;;)
    {
        char line[256];
        int seq, render;
        int status = read_step(line);
        if (status == 0)
            return EXIT_SUCCESS;
        if (status < 0 || !parse_command(line, &seq, cmds, &render) || seq - 1 != gametic)
        {
            fprintf(stderr, "Invalid STEP after tic %d\n", gametic);
            return EXIT_FAILURE;
        }

        // Mirror G_BuildTiccmd so G_Ticker's netgame consistency check stays in sync.
        int buf = (gametic / ticdup) % BACKUPTICS;
        for (int i = 0; i < worker_num_players; ++i)
            cmds[i].consistancy = consistancy[i][buf];

        M_Ticker();
        G_Ticker();
        ++gametic;
        if (render)
        {
            D_Display();
            send_frame(out, seq);
        }
    }

usage:
    fprintf(stderr,
            "usage: %s --wad /absolute/freedoom1.wad --tile full|left|right|x<start>-<end> "
            "[--scale 1|2x1|2] [--players 1..4] [--player 0..3] [--deathmatch 0|1|2]\n",
            argv[0]);
    return EXIT_FAILURE;
}
