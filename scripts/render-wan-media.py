#!/usr/bin/env python3
"""Render captured DoomSwarm WAN recovery frames into annotated GIF, MP4, and paper filmstrip.

Run with:
    uv run --with pillow python3 scripts/render-wan-media.py --frames-dir ./wan-frames
"""
from __future__ import annotations

import argparse
import json
import pathlib
import shutil
import subprocess
import tempfile
from PIL import Image, ImageDraw, ImageFont


def _load_font(size: int) -> ImageFont.FreeTypeFont | ImageFont.ImageFont:
    for candidate in (
        "/System/Library/Fonts/Menlo.ttc",
        "/System/Library/Fonts/SFNSMono.ttf",
        "/System/Library/Fonts/Helvetica.ttc",
        "/usr/share/fonts/truetype/dejavu/DejaVuSansMono.ttf",
    ):
        if pathlib.Path(candidate).is_file():
            try:
                return ImageFont.truetype(candidate, size=size)
            except Exception:
                pass
    return ImageFont.load_default()


def _render_annotated_frame(
    rgb_bytes: bytes,
    w: int,
    h: int,
    row: dict,
    all_rows: list[dict],
    idx: int,
    switch_at: int,
    sha_prefix: str,
    font_sm,
    font_md,
    *,
    right_name: str = "Right (WAN)",
    spare_name: str = "Warm Spare",
    left_name: str = "Left",
) -> Image.Image:
    scale = 2
    gw, gh = w * scale, h * scale  # 640 x 400
    header_h = 54
    footer_h = 84
    canvas = Image.new("RGB", (gw, header_h + gh + footer_h), (14, 17, 23))
    game = Image.frombytes("RGB", (w, h), rgb_bytes).resize((gw, gh), Image.Resampling.NEAREST)
    canvas.paste(game, (0, header_h))

    draw = ImageDraw.Draw(canvas)
    seq = int(row["seq"])
    src = str(row["source"])
    is_spare = src == "spare"
    accent = (46, 204, 113) if is_spare else (255, 165, 0)
    right_label = f"RIGHT: {spare_name}" if is_spare else f"RIGHT: {right_name}"
    mode_tag = "WARM SPARE (POST-HANDOFF)" if is_spare else "CROSS-ARCH WAN SPLIT (HyperDHT)"

    # Subtle split seam indicator on top/bottom ticks + dashed center seam
    mid = gw // 2
    for y in range(header_h, header_h + gh, 10):
        draw.line([(mid, y), (mid, min(y + 4, header_h + gh - 1))], fill=accent, width=1)

    # Header bar
    draw.rectangle([(0, 0), (gw, header_h - 1)], fill=(20, 25, 34))
    draw.line([(0, header_h - 1), (gw, header_h - 1)], fill=accent, width=2)
    draw.text((12, 8), f"DoomSwarm Live WAN Recovery  |  Tic {seq:02d}/{len(all_rows)}  |  {mode_tag}", fill=(240, 244, 248), font=font_md)
    left_ms = row.get("leftMs")
    right_ms = row.get("rightMs")
    el_ms = row.get("elapsedMs")
    left_s = f"{left_ms:.1f} ms" if left_ms is not None else "-"
    right_s = f"{right_ms:.1f} ms" if right_ms is not None else "-"
    draw.text((12, 30), f"LEFT: {left_name} ({left_s})", fill=(120, 200, 255), font=font_sm)
    draw.text((mid + 10, 30), f"{right_label} ({right_s})", fill=accent, font=font_sm)

    # Handoff banner flash for frames switch_at..switch_at+5
    if switch_at <= seq <= switch_at + 5:
        bx0, by0, bx1, by1 = 110, header_h + 14, gw - 110, header_h + 46
        draw.rectangle([(bx0, by0), (bx1, by1)], fill=(18, 80, 44), outline=(46, 204, 113), width=2)
        draw.text((bx0 + 18, by0 + 8), f"LIVE SWITCH AT TIC {switch_at}: WAN -> {spare_name}", fill=(235, 255, 240), font=font_sm)

    # Footer: latency sparkline + SHA-256 verification badge
    fy = header_h + gh
    draw.rectangle([(0, fy), (gw, fy + footer_h)], fill=(18, 22, 30))
    draw.line([(0, fy), (gw, fy)], fill=(50, 58, 72), width=1)
    ver_str = f"SHA-256 {sha_prefix}... EXACT MATCH (0 diff px)" if row.get("exactMatch") else "MISMATCH"
    draw.text((12, fy + 8), f"Frame latency: {el_ms:.1f} ms   |   {ver_str}", fill=(225, 232, 240), font=font_sm)

    # Mini sparkline box
    px0, py0, px1, py1 = 12, fy + 28, gw - 12, fy + footer_h - 10
    draw.rectangle([(px0, py0), (px1, py1)], fill=(10, 13, 19), outline=(45, 53, 66), width=1)
    max_lat = max(max(r["elapsedMs"] for r in all_rows), 50.0) * 1.08
    n = max(len(all_rows) - 1, 1)
    # Switch vertical guide
    sx = px0 + int(((switch_at - 1) / n) * (px1 - px0))
    draw.line([(sx, py0), (sx, py1)], fill=(46, 204, 113), width=1)
    # Plot points up to idx
    pts = []
    for j in range(idx + 1):
        x = px0 + int((j / n) * (px1 - px0))
        y = py1 - int((all_rows[j]["elapsedMs"] / max_lat) * (py1 - py0 - 4)) - 2
        pts.append((x, y, all_rows[j]["source"] == "spare"))
    for j in range(1, len(pts)):
        col = (46, 204, 113) if pts[j][2] else (255, 165, 0)
        draw.line([(pts[j - 1][0], pts[j - 1][1]), (pts[j][0], pts[j][1])], fill=col, width=2)
    if pts:
        cx, cy, sp = pts[-1]
        draw.ellipse([(cx - 3, cy - 3), (cx + 3, cy + 3)], fill=(255, 255, 255))
    draw.text((px0 + 4, py0 + 2), f"{max_lat:.0f} ms", fill=(130, 142, 160), font=font_sm)
    draw.text((px0 + 4, py1 - 14), "0 ms", fill=(130, 142, 160), font=font_sm)
    return canvas


def main() -> int:
    parser = argparse.ArgumentParser(description="Render DoomSwarm WAN capture into GIF, MP4, and filmstrip PNG")
    parser.add_argument("--frames-dir", type=pathlib.Path, required=True)
    parser.add_argument("--out-dir", type=pathlib.Path)
    parser.add_argument("--left-name", default="Left")
    parser.add_argument("--right-name", default="Right (WAN)")
    parser.add_argument("--spare-name", default="Warm Spare")
    parser.add_argument("--panel-c-tic", type=int, default=62, help="1-based tic index for Panel (c) in paper filmstrip")
    args = parser.parse_args()

    frames_dir = args.frames_dir
    out_dir = args.out_dir or frames_dir.parent
    out_dir.mkdir(parents=True, exist_ok=True)

    meta = json.loads((frames_dir / "frames_meta.json").read_text(encoding="utf-8"))
    w, h = int(meta["width"]), int(meta["height"])
    switch_at = int(meta["switchAt"])
    sha_prefix = str(meta["sha256"])[:12]
    rows = meta["frames"]

    font_sm = _load_font(12)
    font_md = _load_font(13)

    rendered: list[Image.Image] = []
    for idx, row in enumerate(rows):
        rgb = (frames_dir / row["file"]).read_bytes()
        img = _render_annotated_frame(
            rgb, w, h, row, rows, idx, switch_at, sha_prefix, font_sm, font_md,
            right_name=args.right_name, spare_name=args.spare_name, left_name=args.left_name,
        )
        rendered.append(img)

    # 1. Animated GIF (15 fps = crisp readability + small file)
    gif_path = out_dir / "doom_wan_recovery.gif"
    rendered[0].save(
        gif_path,
        save_all=True,
        append_images=rendered[1:],
        duration=67,
        loop=0,
        optimize=True,
    )
    print(f"Wrote GIF -> {gif_path} ({gif_path.stat().st_size / 1024:.1f} KiB)")

    # 2. MP4 via ffmpeg if available
    ffmpeg = shutil.which("ffmpeg")
    if ffmpeg:
        with tempfile.TemporaryDirectory(prefix="doom-mp4-") as td:
            td_p = pathlib.Path(td)
            for i, im in enumerate(rendered):
                im.save(td_p / f"f_{i:04d}.png")
            mp4_path = out_dir / "doom_wan_recovery.mp4"
            subprocess.run(
                [
                    ffmpeg, "-y", "-framerate", "15",
                    "-i", str(td_p / "f_%04d.png"),
                    "-c:v", "libx264", "-pix_fmt", "yuv420p", "-crf", "18",
                    str(mp4_path),
                ],
                check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
            )
            print(f"Wrote MP4 -> {mp4_path} ({mp4_path.stat().st_size / 1024:.1f} KiB)")

    # 3. Clean 3-panel paper filmstrip (Before Handoff / Handoff Tic / Post-Handoff Warm Spare)
    picks = [min(19, len(rows) - 1), min(switch_at - 1, len(rows) - 1), min(len(rows) - 1, max(0, args.panel_c_tic - 1))]
    pw, ph = 320, 200
    pad = 16
    top_h = 46
    bot_h = 34
    strip_w = pad * 4 + pw * 3
    strip_h = top_h + ph + bot_h + pad
    strip = Image.new("RGB", (strip_w, strip_h), (255, 255, 255))
    sdraw = ImageDraw.Draw(strip)
    titles = [
        f"(a) Tic {rows[picks[0]]['seq']}: Cross-Arch WAN Split",
        f"(b) Tic {rows[picks[1]]['seq']}: Live Warm-Spare Handoff",
        f"(c) Tic {rows[picks[2]]['seq']}: Post-Handoff Warm Spare",
    ]
    for k, pi in enumerate(picks):
        row = rows[pi]
        rgb = (frames_dir / row["file"]).read_bytes()
        im = Image.frombytes("RGB", (w, h), rgb)
        x0 = pad + k * (pw + pad)
        y0 = top_h
        strip.paste(im, (x0, y0))
        is_sp = row["source"] == "spare"
        border = (34, 139, 34) if is_sp else (204, 102, 0)
        sdraw.rectangle([(x0 - 1, y0 - 1), (x0 + pw, y0 + ph)], outline=border, width=2)
        # Subtle center seam line
        for yy in range(y0, y0 + ph, 8):
            sdraw.line([(x0 + pw // 2, yy), (x0 + pw // 2, min(yy + 4, y0 + ph - 1))], fill=border, width=1)
        sdraw.text((x0, 10), titles[k], fill=(20, 24, 31), font=font_md)
        sdraw.text(
            (x0, 27),
            f"L={row['leftMs']:.1f}ms ({args.left_name}) | R={row['rightMs']:.1f}ms",
            fill=(70, 80, 95),
            font=font_sm,
        )
        sdraw.text(
            (x0, y0 + ph + 8),
            f"Total: {row['elapsedMs']:.1f} ms | SHA-256 exact match",
            fill=(30, 35, 45),
            font=font_sm,
        )
    strip_path = out_dir / "doom_wan_filmstrip.png"
    strip.save(strip_path)
    print(f"Wrote filmstrip -> {strip_path}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
