# Headless Doom worker

From the repository root:

```sh
./engine/build.sh
./engine/test_native.py  # Python 3.10+; no Node or Docker needed
```

The build supports POSIX hosts (tested on macOS and Linux). It needs a C compiler (`CC`, default `cc`), `curl`, `tar`, `unzip`, `patch`, and `sha256sum` or `shasum`. There is no SDL, display server, or audio library dependency. The script downloads the two pinned archives below, verifies SHA-256 even on cache hits, and applies `engine/doomgeneric.patch` to a fresh extraction. Archive files can be pre-seeded in `build/` for offline builds. It outputs `build/doom-worker`, `build/freedoom1.wad` and license notices, with no generated artifacts tracked.

## Pipe protocol

```sh
build/doom-worker --wad "$PWD/build/freedoom1.wad" --tile full
```

`--tile` accepts `full`, `left`, `right`, or `x<start>-<end>` for a half-open absolute column range. Numbers are canonical base-10 (no sign, no leading zero except `0`), with `0 <= start < end <= 320`; for example `x0-106`, `x106-213`, `x213-320` (the canonical 3-way partition). `left` is `x0-160` and `right` is `x160-320`.

`--scale` is optional (default `1`) and may appear in any order: `build/doom-worker --wad ... --tile full --scale 2x1` or `--scale 2`. It selects the emitted resolution:

- `1`: 320x200, every column and row (the default, identical to the four-argument form).
- `2x1`: only even absolute columns `x` in `[first, end)`, all 200 rows; width `ceil(end/2) - ceil(first/2)`, e.g. 160 for `full`.
- `2`: even columns as in `2x1`, plus even rows only; height 100.

Tiles at any scale partition exactly (`x0-106`, `x106-213`, `x213-320` join to the 160-column `full --scale 2` frame). Anything invalid, including an unknown or duplicate `--scale` value, exits with usage and writes nothing to stdout. Scaled workers skip raster work for omitted columns and rows, while the simulation and the fuzz phase stay identical. Fuzz (spectre) pixels read the unwritten odd rows at `2`, so they need not match a subsampled full-resolution frame; the byte-for-byte guarantee is between tiles and `full` at the same scale.

The worker starts a single-player game on Freedoom Phase 1 **E1M1** at skill 3, using Doom's reset RNG state and default high-detail projection. It uses no local config, demos, audio, wall clock, or display. Once it emits `READY\n`, write `STEP <seq> <forward> <side> <turn> <buttons>\n` (decimal, one space between fields). Sequence starts at 1 and must be consecutive; forward/side are in `[-127, 127]`, turn in `[-32768, 32767]`, buttons in `[0, 127]`. Forward/side/turn and classic buttons (fire = 1, use = 2) go directly into Doom's `ticcmd_t`. Each accepted line advances exactly one game tic and produces `FRAME <seq>\n`, followed by 768 active RGB palette bytes and `width × height` packed indexed bytes, where the size follows the tile and `--scale` (320×200 for `full` at scale `1`, 160×200 for `full` at `2x1`, 80×200 for `left` at `2x1`, 160×100 for `full` at `2`). There is no separator after the payload. Logs go to stderr; EOF between records exits normally and protocol errors exit nonzero.

**Multiplayer.** The worker accepts `--players 1..4` (default 1), `--player 0..3` (the local player slot) and `--deathmatch 0|1|2`. `STEP` is valid only for a single-player worker. `MSTEP <seq>` takes one `<forward> <side> <turn> <buttons>` tuple per player, renders, and answers with `FRAME <seq>` like `STEP`. `MSIM <seq>` takes the same tuples but only advances the simulation: it renders nothing and sends no `FRAME`. Both use the same consecutive-sequence rule as `STEP`.

Every role simulates the level and traverses the same visibility data. The tile roles clip **wall, sky, sprite and plane raster writes** at the column/span loops, not by rendering the full world and cropping. Span texture stepping uses the original packed coordinate, and skipped fuzz columns still advance the fuzz phase. HUD and intermission overlays may cover the whole framebuffer; windowed projection and clock-driven wipes are disabled. Upstream's DOS intercept-overrun emulation is disabled because it writes host pointer values into game state.

`test_native.py` drives 840 scripted tics and checks all palettes and tile-reconstructed indices against `full` byte-for-byte, with different command delivery schedules (including a 64-command pipeline). It also checks that `--scale 1` matches the four-argument form, and that `left+right` and the 3-way, 5-way, 7-way, and edge partitions joined byte-for-byte match `full` at each of `1`, `2x1` and `2`. It rejects invalid and duplicate `--scale` values. It also compares live controls against an idle run and checks framing, EOF, and protocol errors. The x-range test runs 3-, 5- and 7-way partitions (odd remainders such as 107 and 45-column tiles), single-column edge tiles, and the legacy halves, checking every tile byte-for-byte against the matching columns of `full` on all 840 tics; it also rejects 43 malformed roles. Pass `--binary` and `--wad` to test alternate build paths; use the pinned assets for the scripted assertions. `test_multiplayer_flags_and_protocol` covers the `--players`, `--player` and `--deathmatch` flags, rejects invalid and duplicate values, and checks `MSTEP`/`MSIM` framing and tuple counts.

## Sources and licenses

- **DoomGeneric**, revision [`e257a09527062bfb986b6e5e0780839b6cbd5b71`](https://github.com/ozkl/doomgeneric/tree/e257a09527062bfb986b6e5e0780839b6cbd5b71), is GPL-licensed (upstream `LICENSE`, copied to `build/DoomGeneric-LICENSE.txt`). The headless C adapter and patches are under GPL-2.0-or-later. If distributing a worker binary or container that includes it, retain the notices and supply GPL-compliant corresponding source, including the pinned upstream sources, this adapter, patch, and build script. The downloaded upstream source archive is retained as `build/doomgeneric.tar.gz`.
- **Freedoom Phase 1**, [release v0.12.1](https://github.com/freedoom/freedoom/releases/tag/v0.12.1), is distributed under its permissive BSD-style license. Keep `build/Freedoom-COPYING.txt` and `build/Freedoom-CREDITS.txt` with distributions of the IWAD. No proprietary Doom assets are needed or included.
