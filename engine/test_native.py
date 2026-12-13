#!/usr/bin/env python3
"""Exercise the real worker over pipes, without Doom or protocol mocks."""

import argparse
import asyncio
from pathlib import Path


WIDTH = 320
HEIGHT = 200
PALETTE = 768
TICS = 840
TIMEOUT = 5

# --scale name -> (scale_x, scale_y)
SCALES = {"1": (1, 1), "2x1": (2, 1), "2": (2, 2)}


def ceil_div(a, b):
    return -(-a // b)


def command(seq, forward=0, side=0, turn=0, buttons=0):
    return f"STEP {seq} {forward} {side} {turn} {buttons}\n".encode("ascii")


def mcommand(verb, seq, player_cmds):
    flat = " ".join(f"{f} {s} {t} {b}" for f, s, t, b in player_cmds)
    return f"{verb} {seq} {flat}\n".encode("ascii")


def coop_cmds(seq, p1_moves=True):
    p0 = (10 if seq > 20 else 0, 0, -64 if seq <= 15 else 64, 1 if seq % 10 == 0 else 0)
    p1 = (35, -25, 192, 0) if p1_moves else (0, 0, 0, 0)
    return [p0, p1, (0, 0, 0, 0), (0, 0, 0, 0)]


def script(seq):
    if seq == 1:
        return command(seq)
    if seq < 104:
        # Enter the corridor ahead, then strafe, turn and shoot.
        return command(seq, forward=25, buttons=2 if seq % 20 == 0 else 0)
    if seq == 104:
        return command(seq, -127, 127, -32768, 127)
    if seq == 105:
        return command(seq, 127, -127, 32767, 0)
    phase = (seq - 106) // 35 % 8
    forward = (28, 25, 0, 40, -20, 15, 25, 0)[phase]
    side = (0, 15, -28, 0, 22, -15, 0, 12)[phase]
    turn = (320, -384, 640, 0, -320, 480, -192, -512)[phase]
    buttons = (1 if seq % 39 < 22 else 0) | (2 if seq % 11 == 0 else 0)
    return command(seq, forward, side, turn, buttons)


def rejoin(left, right):
    return b"".join(left[x:x + WIDTH // 2] + right[x:x + WIDTH // 2]
                    for x in range(0, len(left), WIDTH // 2))


def role_bounds(role):
    """Half-open absolute column range [start, end) of a tile role."""
    if role == "full":
        return 0, WIDTH
    if role == "left":
        return 0, WIDTH // 2
    if role == "right":
        return WIDTH // 2, WIDTH
    start, end = role[1:].split("-")
    return int(start), int(end)


def tile_shape(role, scale="1"):
    """Emitted (width, height) of a tile: even-column sampling, even rows."""
    sx, sy = SCALES[scale]
    start, end = role_bounds(role)
    return ceil_div(end, sx) - ceil_div(start, sx), ceil_div(HEIGHT, sy)


def rejoin_ranges(parts, scale="1"):
    """parts: ordered (start, end, pixels) covering [0, WIDTH) exactly."""
    sx, sy = SCALES[scale]
    full_w = ceil_div(WIDTH, sx)
    rows = ceil_div(HEIGHT, sy)
    out = bytearray(full_w * rows)
    x = 0
    for start, end, pixels in parts:
        ox0, ox1 = ceil_div(start, sx), ceil_div(end, sx)
        assert ox0 == x, f"gap or overlap before column {start}"
        width = ox1 - ox0
        assert len(pixels) == width * rows, "tile payload has the wrong size"
        for y in range(rows):
            out[y * full_w + ox0:y * full_w + ox1] = pixels[y * width:(y + 1) * width]
        x = ox1
    assert x == full_w, "partition does not reach the right edge"
    return bytes(out)


# Half-open column partitions: floor(i*320/N) boundaries, odd remainders,
# single-column edges, and the legacy left/right split as a control.
PARTITIONS = {
    "3-way": [(0, 106), (106, 213), (213, 320)],
    "5-way": [(0, 64), (64, 128), (128, 192), (192, 256), (256, 320)],
    "7-way": [(0, 45), (45, 91), (91, 137), (137, 182), (182, 228), (228, 274), (274, 320)],
    "edges": [(0, 1), (1, 319), (319, 320)],
    "halves": [(0, 160), (160, 320)],
}


class Worker:
    def __init__(self, binary, wad, role, scale=None, *, players=None, player=None, deathmatch=None):
        # scale=None uses the legacy 4-argument form; otherwise --scale is passed.
        self.args = [str(binary), "--wad", str(wad), "--tile", role]
        if scale is not None:
            self.args += ["--scale", scale]
        if players is not None:
            self.args += ["--players", str(players)]
        if player is not None:
            self.args += ["--player", str(player)]
        if deathmatch is not None:
            self.args += ["--deathmatch", str(deathmatch)]
        self.role = role
        self.width, self.height = tile_shape(role, scale or "1")

    async def __aenter__(self):
        self.p = await asyncio.create_subprocess_exec(
            *self.args, stdin=asyncio.subprocess.PIPE,
            stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE,
        )
        self.logs = asyncio.create_task(self.p.stderr.read())
        try:
            assert await self.read(6) == b"READY\n", f"{self.role}: bad READY"
        except BaseException as exc:
            await self.__aexit__(type(exc), exc, exc.__traceback__)
            raise
        return self

    async def __aexit__(self, kind, value, trace):
        if self.p.returncode is None:
            try:
                self.p.kill()
            except ProcessLookupError:
                pass
        if self.p.stdin is not None:
            self.p.stdin.close()
        # Drain even after killing: a pipelined renderer can have paused
        # asyncio's stdout transport at its read limit.
        await asyncio.wait_for(self.p.stdout.read(), TIMEOUT)
        await asyncio.wait_for(self.p.wait(), TIMEOUT)
        logs = await asyncio.wait_for(self.logs, TIMEOUT)
        if kind is not None:
            print(f"{self.role} stderr:\n{logs.decode(errors='replace')}")

    async def read(self, n):
        return await asyncio.wait_for(self.p.stdout.readexactly(n), TIMEOUT)

    async def frame(self, seq):
        header = f"FRAME {seq}\n".encode("ascii")
        assert await self.read(len(header)) == header, f"{self.role}: bad frame {seq} header"
        payload = await self.read(PALETTE + self.width * self.height)
        return payload[:PALETTE], payload[PALETTE:]

    async def step(self, seq, msg):
        await self.send(msg)
        return await self.frame(seq)

    async def send(self, msg):
        self.p.stdin.write(msg)
        await asyncio.wait_for(self.p.stdin.drain(), TIMEOUT)

    async def expect_quiet(self):
        # Wait > one 35 Hz tic, requiring the engine to wait for input.
        try:
            data = await asyncio.wait_for(self.p.stdout.read(1), 0.075)
        except asyncio.TimeoutError:
            return
        raise AssertionError(f"{self.role}: output or EOF without a command: {data!r}")

    async def finish(self, ok=True):
        self.p.stdin.close()
        assert await asyncio.wait_for(self.p.stdout.read(), TIMEOUT) == b"", (
            f"{self.role}: extra data after final frame"
        )
        status = await asyncio.wait_for(self.p.wait(), TIMEOUT)
        assert status == (0 if ok else 1), f"{self.role}: unexpected exit code {status}"


async def test_frames(binary, wad):
    async with (Worker(binary, wad, "full") as full,
                Worker(binary, wad, "left") as left,
                Worker(binary, wad, "right") as right,
                Worker(binary, wad, "full") as idle):
        await asyncio.gather(full.expect_quiet(), left.expect_quiet(), right.expect_quiet())
        palettes = set()
        distinct_first_views = set()
        idle_frames = []
        differs_from_idle = False
        for seq in range(1, TICS + 1):
            # Different pacing: left gets 64 commands at once; full/right
            # receive each only after the previous frame. No tick drops.
            if (seq - 1) % 64 == 0:
                await left.send(b"".join(script(i) for i in range(seq, min(seq + 64, TICS + 1))))
            if seq == 35:
                await asyncio.gather(full.expect_quiet(), right.expect_quiet())
            msg = script(seq)
            (palette, pixels), (lp, li), (rp, ri) = await asyncio.gather(
                full.step(seq, msg), left.frame(seq), right.step(seq, msg),
            )
            assert palette == lp == rp, f"palette mismatch at tic {seq}"
            assert pixels == rejoin(li, ri), f"tile mismatch at tic {seq}"
            palettes.add(palette)
            if seq <= 48:
                idle_pal, idle_pixels = await idle.step(seq, command(seq))
                idle_frames.append(idle_pixels)
                assert len(set(pixels)) > 16, f"blank or degenerate frame at tic {seq}"
                if seq == 1:
                    assert (palette, pixels) == (idle_pal, idle_pixels), "startup differs"
                # Top rows contain the world, not the status bar or weapon.
                view = pixels[:65 * WIDTH]
                distinct_first_views.add(view)
                differs_from_idle |= view != idle_pixels[:65 * WIDTH]
        assert len(distinct_first_views) > 10, "forward motion didn't change the view"
        assert differs_from_idle, "movement produced the idle camera view"
        assert len(palettes) > 1, "scripted damage/pickups never changed the palette"
        await asyncio.gather(full.finish(), left.finish(), right.finish(), idle.finish())
        print(f"{TICS} full vs rejoined tile frames matched byte-for-byte; "
              f"{len(palettes)} distinct palettes; forward motion differs from idle")
    return idle_frames


async def test_controls(binary, wad, idle_frames):
    world = slice(0, 65 * WIDTH)
    status_bar = slice(168 * WIDTH, None)
    for name, fields, area in [
        ("strafe", {"side": 24}, world),
        ("turn", {"turn": 640}, world),
        ("fire", {"buttons": 1}, status_bar),
    ]:
        changed = False
        async with Worker(binary, wad, "full") as worker:
            for seq in range(1, 21):
                _, pixels = await worker.step(seq, command(seq, **fields))
                changed |= pixels[area] != idle_frames[seq - 1][area]
            await worker.finish()
        assert changed, f"{name} command had no observable effect"
    print("strafe and turn changed the camera; fire changed the status bar")


async def test_ranges(binary, wad, scale="1"):
    """Each x-range worker must equal the matching columns of a full worker."""
    from contextlib import AsyncExitStack

    async with AsyncExitStack() as stack:
        full = await stack.enter_async_context(Worker(binary, wad, "full", scale))
        tiles = {}
        for name, parts in PARTITIONS.items():
            for start, end in parts:
                role = f"x{start}-{end}"
                if role not in tiles:
                    tiles[role] = await stack.enter_async_context(Worker(binary, wad, role, scale))
        # Legacy names must still equal their explicit range spelling.
        left = await stack.enter_async_context(Worker(binary, wad, "left", scale))
        right = await stack.enter_async_context(Worker(binary, wad, "right", scale))
        palettes = set()
        for seq in range(1, TICS + 1):
            msg = script(seq)
            roles = list(tiles)
            results = await asyncio.gather(
                full.step(seq, msg), *(tiles[r].step(seq, msg) for r in roles),
                left.step(seq, msg), right.step(seq, msg),
            )
            (palette, pixels), tile_results = results[0], results[1:1 + len(roles)]
            lp, li = results[-2]
            rp, ri = results[-1]
            assert lp == palette and rp == palette, f"legacy palette mismatch at tic {seq}"
            by_role = dict(zip(roles, tile_results))
            for tp, _ in tile_results:
                assert tp == palette, f"tile palette mismatch at tic {seq}"
            for name, parts in PARTITIONS.items():
                ordered = [(s, e, by_role[f"x{s}-{e}"][1]) for s, e in parts]
                assert rejoin_ranges(ordered, scale) == pixels, f"{scale} {name} mismatch at tic {seq}"
            assert rejoin_ranges([(0, 160, li), (160, 320, ri)], scale) == pixels, (
                f"{scale} legacy halves mismatch at tic {seq}")
            palettes.add(palette)
        for worker in [full, left, right, *tiles.values()]:
            await worker.finish()
    assert len(palettes) > 1, "range check never exercised more than one palette"
    print(f"--scale {scale}: {TICS} tics: {len(tiles)} x-ranges across {len(PARTITIONS)} "
          f"partitions matched full byte-for-byte; {len(palettes)} palettes")


async def test_scale_one_is_default(binary, wad):
    """--scale 1 (six-argument form) must be byte-identical to the legacy form."""
    async with (Worker(binary, wad, "full") as plain,
                Worker(binary, wad, "full", "1") as scaled):
        for seq in range(1, 241):
            msg = script(seq)
            a, b = await asyncio.gather(plain.step(seq, msg), scaled.step(seq, msg))
            assert a == b, f"--scale 1 differs from the default at tic {seq}"
        await asyncio.gather(plain.finish(), scaled.finish())
    print("--scale 1 matched the four-argument default byte-for-byte")


async def test_scale_flags(binary, wad):
    import subprocess
    wad = str(wad)
    ok = [
        ["--scale", "2", "--tile", "x1-9", "--wad", wad],
        ["--tile", "x1-9", "--scale", "2x1", "--wad", wad],
        ["--wad", wad, "--scale", "1", "--tile", "full"],
        ["--wad", wad, "--tile", "left"],
    ]
    for args in ok:
        proc = subprocess.run(
            [str(binary), *args], stdin=subprocess.DEVNULL, capture_output=True, timeout=TIMEOUT,
        )
        assert proc.returncode == 0, f"{args} exited {proc.returncode}: {proc.stderr!r}"
        assert proc.stdout == b"READY\n", f"{args} wrote {proc.stdout!r} instead of READY"
    base = ["--wad", wad, "--tile", "full"]
    bad = [
        base + ["--scale", ""],
        base + ["--scale", "3"],
        base + ["--scale", "4"],
        base + ["--scale", "2X1"],
        base + ["--scale", "2x2"],
        base + ["--scale", "02"],
        base + ["--scale", "1.0"],
        base + ["--scale", "-1"],
        base + ["--scale", "2 "],
        base + ["--scale", "x2"],
        base + ["--scale", "2x"],
        base + ["--scale"],
        base + ["--scale", "2", "--scale", "2"],
        base + ["--scale", "2", "--extra", "x"],
        base + ["--bogus", "2"],
        ["--wad", wad, "--wad", wad, "--tile", "full"],
        ["--wad", wad, "--tile", "full", "--tile", "full"],
        ["--wad", wad, "--tile", "x1-9", "--scale", "2", "--scale", "2x1"],
        ["--wad", wad, "--scale", "2"],
        ["--tile", "full", "--scale", "2"],
        ["--wad", wad, "--tile", "full", "--scale"],
        ["--wad", wad, "--tile", "x1-1", "--scale", "9"],
        ["--wad", wad, "--tile", "x0-1-2", "--scale", "2"],
    ]
    for args in bad:
        proc = subprocess.run(
            [str(binary), *args], stdin=subprocess.DEVNULL, capture_output=True, timeout=TIMEOUT,
        )
        assert proc.returncode == 1, f"{args!r} accepted (exit {proc.returncode})"
        assert proc.stdout == b"", f"{args!r} wrote to stdout"
        assert b"usage:" in proc.stderr, f"{args!r} had no usage message"
    print(f"{len(ok)} --scale flag orders accepted; {len(bad)} invalid or duplicate "
          "--scale invocations rejected with usage and no output")


async def test_invalid_roles(binary, wad):
    import subprocess
    bad = [
        "", "Full", "FULL", "full ", " full", "left2", "right-", "middle", "x",
        "x-", "x5", "x5-", "-5", "x-5", "x+1-5", "x 1-5", "x1 -5", "X1-5",
        "x01-5", "x1-05", "x00-5", "x0-00", "x0-010", "x00", "x5-5", "x10-5",
        "x0-321", "x320-321", "x320-320", "x321-322", "x0-1-2", "x0--5",
        "x1e1-5", "x0x-5", "x0_10", "x0-10x", "x0-10 ", "x0,10", "x0.10",
        "x99999999999-100000000000", "x4294967296-4294967297", "x0-2147483648",
        "x\u00e9-5",
    ]
    for role in bad:
        proc = subprocess.run(
            [str(binary), "--wad", str(wad), "--tile", role],
            stdin=subprocess.DEVNULL, capture_output=True, timeout=TIMEOUT,
        )
        assert proc.returncode == 1, f"tile {role!r} accepted (exit {proc.returncode})"
        assert proc.stdout == b"", f"tile {role!r} wrote to stdout"
        assert b"usage:" in proc.stderr, f"tile {role!r} had no usage message"
    print(f"{len(bad)} malformed tile roles rejected with usage and no output")


async def test_protocol(binary, wad):
    bad = [
        b"STEP 2 0 0 0 0\n",        # skipped sequence at start
        b"STEP 0 0 0 0 0\n",        # invalid sequence and value overflows
        b"STEP 2147483648 0 0 0 0\n",
        b"STEP 1 -128 0 0 0\n",
        b"STEP 1 0 128 0 0\n",
        b"STEP 1 0 0 32768 0\n",
        b"STEP 1 0 0 0 128\n",
        b"STEP 1 0 0 0 0 extra\n",
        b"STEP 1 0 0 0 0\x00\n",
        b"STEP 1 0 0 0 0",           # truncated at EOF
        b"STEP " + b"0" * 512 + b"\n",
    ]
    for msg in bad:
        async with Worker(binary, wad, "full") as w:
            await w.send(msg)
            await w.finish(ok=False)
    async with Worker(binary, wad, "right") as w:
        # Fragment a line, then reject a duplicate after producing one frame.
        await w.send(b"STEP 1 0 ")
        await w.expect_quiet()
        await w.step(1, b"0 0 0\n")
        await w.send(command(1))
        await w.finish(ok=False)
    async with Worker(binary, wad, "left") as w:
        await w.finish()
    print("pipe protocol: startup, no unsolicited output, fragmented input, 64 queued, EOF, "
          "and malformed/duplicate input passed")


async def test_multiplayer_flags_and_protocol(binary, wad):
    import subprocess
    wad_s = str(wad)
    ok = [
        ["--wad", wad_s, "--tile", "full", "--players", "1", "--player", "0", "--deathmatch", "0"],
        ["--deathmatch", "2", "--player", "3", "--players", "4", "--scale", "2", "--tile", "right", "--wad", wad_s],
        ["--players", "2", "--tile", "left", "--wad", wad_s, "--deathmatch", "1", "--player", "1"],
    ]
    for args in ok:
        proc = subprocess.run(
            [str(binary), *args], stdin=subprocess.DEVNULL, capture_output=True, timeout=TIMEOUT,
        )
        assert proc.returncode == 0, f"{args} exited {proc.returncode}: {proc.stderr!r}"
        assert proc.stdout == b"READY\n", f"{args} wrote {proc.stdout!r} instead of READY"

    base = ["--wad", wad_s, "--tile", "full"]
    bad = [
        base + ["--players", "0"],
        base + ["--players", "5"],
        base + ["--players", "01"],
        base + ["--players", "-1"],
        base + ["--players", ""],
        base + ["--players"],
        base + ["--players", "2", "--players", "2"],
        base + ["--player", "1"],                    # player >= default players (1)
        base + ["--players", "2", "--player", "2"],  # player == players
        base + ["--players", "4", "--player", "4"],
        base + ["--players", "4", "--player", "-1"],
        base + ["--players", "4", "--player", "00"],
        base + ["--players", "4", "--player", "0", "--player", "1"],
        base + ["--deathmatch", "3"],
        base + ["--deathmatch", "-1"],
        base + ["--deathmatch", "01"],
        base + ["--deathmatch", ""],
        base + ["--deathmatch", "1", "--deathmatch", "2"],
    ]
    for args in bad:
        proc = subprocess.run(
            [str(binary), *args], stdin=subprocess.DEVNULL, capture_output=True, timeout=TIMEOUT,
        )
        assert proc.returncode == 1, f"{args!r} accepted (exit {proc.returncode})"
        assert proc.stdout == b"", f"{args!r} wrote to stdout"
        assert b"usage:" in proc.stderr, f"{args!r} had no usage message"

    # Protocol rejections for multiplayer commands.
    bad_msgs = [
        b"STEP 1 0 0 0 0\n",                                            # STEP disallowed for --players > 1
        b"MSTEP 1 0 0 0 0\n",                                           # too few player tuples
        b"MSTEP 1 0 0 0 0 0 0 0 0 0 0 0 0\n",                           # too many player tuples
        b"MSIM 1 0 0 0 0\n",                                            # too few tuples for MSIM
        b"MSIM 2 0 0 0 0 0 0 0 0\n",                                    # skipped seq
        b"MSTEP 1 0 0 0 0 0 0 0 0 \n",                                  # trailing space
    ]
    for msg in bad_msgs:
        async with Worker(binary, wad, "full", "2", players=2, player=0) as w:
            await w.send(msg)
            await w.finish(ok=False)

    # Single-player MSTEP and MSIM must also work cleanly and match STEP.
    async with (Worker(binary, wad, "full", "2") as sp_step,
                Worker(binary, wad, "full", "2", players=1, player=0) as sp_mstep):
        for seq in range(1, 11):
            a, b = await asyncio.gather(
                sp_step.step(seq, command(seq, 20, 0, 128, 0)),
                sp_mstep.step(seq, mcommand("MSTEP", seq, [(20, 0, 128, 0)])),
            )
            assert a == b, f"1-player MSTEP differed from STEP at tic {seq}"
        await asyncio.gather(sp_step.finish(), sp_mstep.finish())

    print(f"{len(ok)} multiplayer flag orders accepted; {len(bad)} invalid flag invocations "
          f"and {len(bad_msgs)} bad multiplayer messages rejected")


async def test_coop_4p_pov_and_tiles(binary, wad):
    """4-player Co-op: distinct POVs, player 0 sees player 1 move, and left+right == full."""
    tics = 40
    scale = "2"
    async with (Worker(binary, wad, "full", scale, players=4, player=0) as p0_full,
                Worker(binary, wad, "left", scale, players=4, player=0) as p0_left,
                Worker(binary, wad, "right", scale, players=4, player=0) as p0_right,
                Worker(binary, wad, "full", scale, players=4, player=1) as p1_full,
                Worker(binary, wad, "left", scale, players=4, player=1) as p1_left,
                Worker(binary, wad, "right", scale, players=4, player=1) as p1_right,
                Worker(binary, wad, "full", scale, players=4, player=0) as p0_still):
        pov_diffs = 0
        sees_p1_diffs = 0
        for seq in range(1, tics + 1):
            msg = mcommand("MSTEP", seq, coop_cmds(seq, p1_moves=True))
            msg_still = mcommand("MSTEP", seq, coop_cmds(seq, p1_moves=False))
            (p0p, p0i), (p0lp, p0li), (p0rp, p0ri), (p1p, p1i), (p1lp, p1li), (p1rp, p1ri), (_, p0si) = (
                await asyncio.gather(
                    p0_full.step(seq, msg), p0_left.step(seq, msg), p0_right.step(seq, msg),
                    p1_full.step(seq, msg), p1_left.step(seq, msg), p1_right.step(seq, msg),
                    p0_still.step(seq, msg_still),
                )
            )
            assert p0p == p0lp == p0rp, f"4p coop p0 palette mismatch at tic {seq}"
            assert p0i == rejoin_ranges([(0, 160, p0li), (160, 320, p0ri)], scale), (
                f"4p coop p0 tile mismatch at tic {seq}"
            )
            assert p1p == p1lp == p1rp, f"4p coop p1 palette mismatch at tic {seq}"
            assert p1i == rejoin_ranges([(0, 160, p1li), (160, 320, p1ri)], scale), (
                f"4p coop p1 tile mismatch at tic {seq}"
            )
            if p0i != p1i:
                pov_diffs += 1
            if p0i != p0si:
                sees_p1_diffs += 1
        assert pov_diffs == tics, f"expected p0 and p1 POVs to differ every tic, got {pov_diffs}/{tics}"
        assert sees_p1_diffs > 10, (
            f"p0 view barely changed when p1 moved ({sees_p1_diffs}/{tics} frames differed)"
        )
        await asyncio.gather(
            p0_full.finish(), p0_left.finish(), p0_right.finish(),
            p1_full.finish(), p1_left.finish(), p1_right.finish(),
            p0_still.finish(),
        )
    print(f"4-player co-op ({tics} tics, --scale {scale}): p0 & p1 left+right matched full "
          f"byte-for-byte; distinct POVs ({pov_diffs}/{tics}); p0 observed p1 moving ({sees_p1_diffs}/{tics})")


async def test_deathmatch2(binary, wad):
    """4-player Deathmatch 2.0 (--deathmatch 2) boots cleanly and stitches left+right == full."""
    tics = 40
    scale = "2"
    async with (Worker(binary, wad, "full", scale, players=4, player=0, deathmatch=2) as full,
                Worker(binary, wad, "left", scale, players=4, player=0, deathmatch=2) as left,
                Worker(binary, wad, "right", scale, players=4, player=0, deathmatch=2) as right):
        for seq in range(1, tics + 1):
            msg = mcommand("MSTEP", seq, coop_cmds(seq, p1_moves=True))
            (fp, fi), (lp, li), (rp, ri) = await asyncio.gather(
                full.step(seq, msg), left.step(seq, msg), right.step(seq, msg),
            )
            assert fp == lp == rp, f"deathmatch 2 palette mismatch at tic {seq}"
            assert fi == rejoin_ranges([(0, 160, li), (160, 320, ri)], scale), (
                f"deathmatch 2 tile mismatch at tic {seq}"
            )
        await asyncio.gather(full.finish(), left.finish(), right.finish())
    print(f"4-player deathmatch 2.0 ({tics} tics, --scale {scale}): left+right matched full byte-for-byte")


async def test_msim_catchup(binary, wad):
    """30 MSIMs + MSTEP 31 (and mid-game catch-up past BACKUPTICS=128) match full MSTEP runs."""
    scale = "2"
    async with (Worker(binary, wad, "full", scale, players=4, player=0) as full_run,
                Worker(binary, wad, "full", scale, players=4, player=0) as fast_run):
        # First phase: 30 MSIMs silently, then MSTEP 31 vs 31 full MSTEPs.
        await fast_run.send(b"".join(mcommand("MSIM", seq, coop_cmds(seq)) for seq in range(1, 31)))
        await fast_run.expect_quiet()
        full_31 = None
        for seq in range(1, 32):
            full_31 = await full_run.step(seq, mcommand("MSTEP", seq, coop_cmds(seq)))
        fast_31 = await fast_run.step(31, mcommand("MSTEP", 31, coop_cmds(31)))
        assert fast_31[0] == full_31[0], "MSIM catch-up palette mismatch at tic 31"
        assert fast_31[1] == full_31[1], "MSIM catch-up pixel mismatch at tic 31"

        # Second phase: continue past BACKUPTICS (128) to tic 140 via MSIM, then render tic 141.
        await fast_run.send(b"".join(mcommand("MSIM", seq, coop_cmds(seq)) for seq in range(32, 141)))
        await fast_run.expect_quiet()
        full_141 = None
        for seq in range(32, 142):
            full_141 = await full_run.step(seq, mcommand("MSTEP", seq, coop_cmds(seq)))
        fast_141 = await fast_run.step(141, mcommand("MSTEP", 141, coop_cmds(141)))
        assert fast_141[0] == full_141[0], "MSIM catch-up palette mismatch at tic 141"
        assert fast_141[1] == full_141[1], "MSIM catch-up pixel mismatch at tic 141"

        await asyncio.gather(full_run.finish(), fast_run.finish())
    print("MSIM fast catch-up: tic 31 (after 30 MSIMs) and tic 141 (past BACKUPTICS=128) "
          "matched full MSTEP byte-for-byte (palette + pixels)")


async def run(binary, wad):
    idle_frames = await test_frames(binary, wad)
    await test_controls(binary, wad, idle_frames)
    await test_protocol(binary, wad)
    await test_invalid_roles(binary, wad)
    await test_scale_flags(binary, wad)
    await test_scale_one_is_default(binary, wad)
    await test_multiplayer_flags_and_protocol(binary, wad)
    await test_coop_4p_pov_and_tiles(binary, wad)
    await test_deathmatch2(binary, wad)
    await test_msim_catchup(binary, wad)
    for scale in SCALES:
        await test_ranges(binary, wad, scale)


if __name__ == "__main__":
    if not __debug__:
        raise SystemExit("Run this test with Python assertions enabled")
    build = Path(__file__).resolve().parents[1] / "build"
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--binary", type=Path, default=build / "doom-worker")
    parser.add_argument("--wad", type=Path, default=build / "freedoom1.wad")
    args = parser.parse_args()
    asyncio.run(run(args.binary.resolve(), args.wad.resolve()))
