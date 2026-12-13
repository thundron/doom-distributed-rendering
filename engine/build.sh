#!/bin/sh
# Build pinned DoomGeneric + prepare Freedoom Phase 1, with no GUI/audio libs.
set -eu
export LC_ALL=C
engine=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
build=$(dirname -- "$engine")/build
mkdir -p "$build"
stage=$(mktemp -d "$build/.engine.XXXXXXXX")
trap 'rm -rf "$stage"' EXIT
trap 'exit 1' HUP INT TERM

if command -v sha256sum >/dev/null 2>&1; then
    sha256() { sha256sum; }
else
    sha256() { shasum -a 256; }
fi

verify() {
    sum=$(sha256 < "$1")
    if [ "${sum%% *}" != "$2" ]; then
        echo "SHA-256 mismatch: $1 (remove a bad cached archive before retrying)" >&2
        exit 1
    fi
}

fetch() {
    if [ ! -f "$build/$1" ]; then
        curl -fLSs --retry 3 --connect-timeout 15 --max-time 180 "$2" -o "$stage/$1"
        verify "$stage/$1" "$3"
        mv "$stage/$1" "$build/$1"
    else
        verify "$build/$1" "$3"
    fi
}

doom_rev=e257a09527062bfb986b6e5e0780839b6cbd5b71
fetch doomgeneric.tar.gz "https://codeload.github.com/ozkl/doomgeneric/tar.gz/$doom_rev" \
    26f8f60daa6c6e4d3c01e5eac9fb700d592dede803d13ac848154ff356b2a2e7
freedoom_rev=0.12.1
fetch freedoom.zip "https://github.com/freedoom/freedoom/releases/download/v$freedoom_rev/freedoom-$freedoom_rev.zip" \
    f42c6810fc89b0282de1466c2c9c7c9818031a8d556256a6db1b69f6a77b5806

mkdir "$stage/source"
tar -xzf "$build/doomgeneric.tar.gz" --strip-components=1 -C "$stage/source"
( cd "$stage/source" && patch -f -F 0 -p1 < "$engine/doomgeneric.patch" )

# Build the upstream core, replacing its video/input/timer platform files.
# Retain the original fixed-point wraparound semantics on modern compilers.
(
    cd "$stage/source/doomgeneric"
    "${CC:-cc}" -std=gnu11 -O2 -fwrapv -fno-strict-aliasing -fcommon \
        -DDOOM_WORKER -DNORMALUNIX -D_DEFAULT_SOURCE -I. \
        -o "$stage/doom-worker" "$engine/worker.c" \
        dummy.c am_map.c doomdef.c doomstat.c dstrings.c d_event.c d_items.c \
        d_iwad.c d_loop.c d_main.c d_mode.c d_net.c f_finale.c f_wipe.c \
        g_game.c hu_lib.c hu_stuff.c info.c i_endoom.c i_joystick.c \
        i_sound.c i_system.c memio.c m_argv.c m_bbox.c m_cheat.c m_config.c \
        m_controls.c m_fixed.c m_menu.c m_misc.c m_random.c p_ceilng.c \
        p_doors.c p_enemy.c p_floor.c p_inter.c p_lights.c p_map.c p_maputl.c \
        p_mobj.c p_plats.c p_pspr.c p_saveg.c p_setup.c p_sight.c p_spec.c \
        p_switch.c p_telept.c p_tick.c p_user.c r_bsp.c r_data.c r_draw.c \
        r_main.c r_plane.c r_segs.c r_sky.c r_things.c s_sound.c sha1.c \
        sounds.c statdump.c st_lib.c st_stuff.c tables.c v_video.c wi_stuff.c \
        w_checksum.c w_file.c w_file_stdc.c w_main.c w_wad.c z_zone.c -lm
)

unzip -p "$build/freedoom.zip" "freedoom-$freedoom_rev/freedoom1.wad" > "$stage/freedoom1.wad"
unzip -p "$build/freedoom.zip" "freedoom-$freedoom_rev/COPYING.txt" > "$stage/Freedoom-COPYING.txt"
unzip -p "$build/freedoom.zip" "freedoom-$freedoom_rev/CREDITS.txt" > "$stage/Freedoom-CREDITS.txt"
cp "$stage/source/LICENSE" "$stage/DoomGeneric-LICENSE.txt"
for name in DoomGeneric-LICENSE.txt Freedoom-COPYING.txt Freedoom-CREDITS.txt freedoom1.wad doom-worker; do
    mv "$stage/$name" "$build/$name"
done
printf 'Built %s/doom-worker and %s/freedoom1.wad\n' "$build" "$build"
